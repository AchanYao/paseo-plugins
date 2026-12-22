// Parse session transcripts and render paginated chat cards as HTML. No DOM.

export const PAGE_MAX = 4000;
export const FORMATS = [
  { id: "omp", label: "omp / pi" },
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "grok", label: "Grok Build" },
  { id: "paseo", label: "Paseo / 通用" },
];

export const THEMES = [
  { id: "wechat", label: "微信经典" },
  { id: "editorial", label: "纸感编辑" },
  { id: "ink", label: "深墨极简" },
];

const THEME_IDS = new Set(THEMES.map((item) => item.id));

const METRICS = {
  phone: {
    header: 49,
    mainPad: 42,
    footer: 38,
    contentWidth: 268,
    font: 16,
    line: 26,
    paraGap: 10,
    rowGap: 16,
    bubblePad: 22,
    time: 36,
    codeLine: 20,
    codeCaption: 22,
  },
  pc: {
    header: 65,
    mainPad: 60,
    footer: 42,
    contentWidth: 836,
    font: 14,
    line: 26,
    paraGap: 10,
    rowGap: 18,
    bubblePad: 22,
    time: 36,
    codeLine: 20,
    codeCaption: 22,
  },
};

function svg(body) {
  const doc = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40">${body}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(doc)}`;
}

export const PRESETS = [
  {
    id: "claude",
    label: "Claude",
    url: "./avatars/claude.jpg",
  },
  {
    id: "gpt",
    label: "GPT",
    url: "./avatars/gpt.jpg",
  },
  {
    id: "grok",
    label: "Grok",
    url: "./avatars/grok.jpg",
  },
  {
    id: "gemini",
    label: "Gemini",
    url: "./avatars/gemini.jpg",
  },
  {
    id: "qwen",
    label: "Qwen",
    url: "./avatars/qwen.jpg",
  },
  {
    id: "kimi",
    label: "Kimi",
    url: "./avatars/kimi.jpg",
  },
];

const PRESET_BY_ID = new Map(PRESETS.map((item) => [item.id, item]));

export const DEFAULT_THEM = PRESETS[0].url;
export const DEFAULT_ME = svg(
  `<rect width="40" height="40" fill="#3a3a3a"/><circle cx="20" cy="15" r="6" fill="#fff"/><path d="M8 34c1.5-7 6-10 12-10s10.5 3 12 10" fill="#fff"/>`,
);

export function resolvePresetAvatar(modelOrId, fallback = DEFAULT_THEM) {
  const raw = String(modelOrId || "").trim().toLowerCase();
  if (!raw) return fallback;
  const leaf = raw.split("/").pop() || raw;
  let id = "";
  if (/(?:^|[\s/_.:-])claude|anthropic/i.test(raw)) id = "claude";
  else if (/(?:^|[\s/_.:-])gemini/i.test(raw)) id = "gemini";
  else if (/(?:^|[\s/_.:-])grok/i.test(raw)) id = "grok";
  else if (/(?:^|[\s/_.:-])qwen/i.test(raw)) id = "qwen";
  else if (/(?:^|[\s/_.:-])kimi|moonshot/i.test(raw)) id = "kimi";
  else if (
    /(?:^|[\s/_.:-])gpt(?:$|[\s/_.:-]|\d)/i.test(leaf)
    || /(?:^|[\s/_.:-])(?:o1|o3|o4|codex|chatgpt|openai)(?:$|[\s/_.:-])/i.test(leaf)
    || /(?:^|[\s/_.:-])(?:gpt|codex|openai)(?:$|[\s/_.:-]|\d)/i.test(raw)
  ) {
    id = "gpt";
  }
  return PRESET_BY_ID.get(id)?.url ?? fallback;
}

function normalizeTheme(theme) {
  return THEME_IDS.has(theme) ? theme : "wechat";
}

export const CHAT_CSS = `
.stage { color: #111; font-family: "PingFang SC", "Microsoft YaHei", "Noto Sans SC", sans-serif; }
.stage:not(.live) { min-height: 100vh; }
.stage:not(.is-pc) { background: #ededed; }
.sheet { display: flex; justify-content: center; }
.screen { width: min(420px, 100%); margin: 0 auto; background: #ededed; }
.screen header {
  height: 48px; display: flex; align-items: center; justify-content: space-between;
  padding: 0 12px; background: #ededed; border-bottom: 1px solid #d6d6d6;
}
.back, .more { width: 28px; font-size: 22px; line-height: 1; color: #111; }
.more { text-align: right; letter-spacing: 1px; font-size: 18px; }
.head-av { display: none; }
.who { font-size: 17px; font-weight: 600; }
.screen main { padding: 14px 12px 28px; }
.time { text-align: center; color: #6f6f6f; font-size: 12px; margin: 6px 0 14px; }
.row { display: flex; align-items: flex-start; gap: 8px; margin: 0 0 16px; }
.row.me { flex-direction: row-reverse; }
.av {
  width: 40px; height: 40px; border-radius: 4px; flex: none;
  background: #ddd center/cover no-repeat;
}
.bubble {
  max-width: min(292px, calc(100% - 56px));
  padding: 9px 12px; border-radius: 4px; font-size: 16px; line-height: 1.5;
  position: relative; overflow-wrap: anywhere;
}
.row.them .bubble { background: #fff; }
.row.me .bubble { background: #95ec69; }
.row.them .bubble:before, .row.me .bubble:after {
  content: ""; position: absolute; top: 14px; border: 6px solid transparent;
}
.row.them .bubble:before { left: -6px; border-right-color: #fff; border-left: 0; }
.row.me .bubble:after { right: -6px; border-left-color: #95ec69; border-right: 0; }
.bubble p { margin: 0 0 8px; }
.bubble p:last-child, .bubble ul:last-child, .bubble ol:last-child, .bubble figure:last-child,
.bubble blockquote:last-child, .bubble hr:last-child { margin-bottom: 0; }
.bubble p.h { font-weight: 650; }
.bubble ul, .bubble ol { margin: 0 0 8px; padding-left: 1.15em; }
.bubble li { margin: 0 0 4px; }
.bubble blockquote {
  margin: 0 0 8px; padding: 4px 10px;
  border-left: 3px solid rgba(0,0,0,.22);
  background: rgba(0,0,0,.035); border-radius: 0 3px 3px 0;
  color: rgba(0,0,0,.72);
}
.bubble blockquote p { margin: 0 0 4px; }
.bubble blockquote p:last-child { margin-bottom: 0; }
.bubble hr {
  border: 0; border-top: 1px solid rgba(0,0,0,.14);
  margin: 10px 0;
}
.bubble code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Sarasa Mono SC", monospace;
  font-size: 0.86em; background: rgba(0,0,0,.06); border-radius: 3px; padding: 1px 4px;
}
figure.code { margin: 8px 0; background: rgba(0,0,0,.065); border-radius: 4px; overflow: hidden; }
figure.code figcaption {
  display: flex; justify-content: space-between; align-items: center; gap: 8px;
  padding: 5px 8px 3px; font-size: 11px; color: #767676;
  border-bottom: 1px solid rgba(0,0,0,.05);
}
figure.code figcaption.code-lang {
  justify-content: flex-end; text-transform: lowercase; letter-spacing: 0.03em;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
figure.code pre {
  margin: 0; padding: 6px 8px 8px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Sarasa Mono SC", monospace;
  font-size: 12px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere;
}
.card-footer {
  padding: 10px 14px 14px; text-align: center;
  font-size: 11px; line-height: 1.4; color: #7d7d7d;
  border-top: 1px solid rgba(0,0,0,.08);
  letter-spacing: 0.02em;
}
.stage.is-pc { background: #e6e6e6; }
.stage.is-pc .screen {
  width: 100%; max-width: 1080px; background: #f5f5f5; box-shadow: 0 0 0 1px #ddd;
}
.stage.is-pc .screen header {
  height: 64px; padding: 0 22px; gap: 12px; justify-content: flex-start;
  background: #f5f5f5; border-bottom: 1px solid #e7e7e7;
}
.stage.is-pc .back { display: none; }
.stage.is-pc .head-av { display: block; width: 36px; height: 36px; }
.stage.is-pc .who { font-size: 18px; }
.stage.is-pc .more { margin-left: auto; width: auto; font-size: 20px; }
.stage.is-pc .screen main { padding: 20px 28px 40px; }
.stage.is-pc .row { gap: 10px; margin-bottom: 18px; }
.stage.is-pc .av { width: 36px; height: 36px; }
.stage.is-pc .bubble {
  max-width: min(860px, calc(100% - 92px));
  font-size: 14px; line-height: 1.65;
}
.stage.is-pc figure.code pre { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 13px; }
.stage.is-pc .card-footer { padding: 12px 28px 16px; }

/* Theme: editorial (warm archival paper, crisp hairline framing) */
.stage[data-theme="editorial"],
.stage.is-pc[data-theme="editorial"] { background: #ece7dc; color: #1f1d19; }
.screen[data-theme="editorial"],
.stage.is-pc .screen[data-theme="editorial"] {
  background: #f6f3ec; color: #1f1d19;
  box-shadow: 0 0 0 1px #ddd6c7;
}
.screen[data-theme="editorial"] header,
.stage.is-pc .screen[data-theme="editorial"] header {
  background: #f6f3ec; border-bottom: 1px solid #ddd6c7;
}
.screen[data-theme="editorial"] .back,
.screen[data-theme="editorial"] .more { color: #8a8172; }
.screen[data-theme="editorial"] .who {
  font-family: "Songti SC", "Noto Serif SC", "Source Han Serif SC", Georgia, serif;
  color: #1f1d19; letter-spacing: 0.02em;
}
.screen[data-theme="editorial"] .time { color: #6e6659; font-size: 11px; letter-spacing: 0.04em; }
.screen[data-theme="editorial"] .av {
  border-radius: 6px; box-shadow: 0 0 0 1px rgba(31,29,25,.1); background-color: #e4ddd0;
}
.screen[data-theme="editorial"] .bubble { border-radius: 6px; }
.screen[data-theme="editorial"] .row.them .bubble {
  background: #fcfbf8; border: 1px solid #e2dcce; color: #23201b;
}
.screen[data-theme="editorial"] .row.me .bubble {
  background: #eae4d6; border: 1px solid #d9d0be; color: #1f1d19;
}
.screen[data-theme="editorial"] .row.them .bubble:before,
.screen[data-theme="editorial"] .row.me .bubble:after { display: none; }
.screen[data-theme="editorial"] .bubble p.h {
  font-family: "Songti SC", "Noto Serif SC", "Source Han Serif SC", Georgia, serif;
  color: #191612;
}
.screen[data-theme="editorial"] .bubble blockquote {
  border-left: 2.5px solid #b8ad99; background: rgba(31,29,25,.03); color: #5c5549;
}
.screen[data-theme="editorial"] .bubble hr { border-top-color: #ddd6c7; }
.screen[data-theme="editorial"] .bubble code {
  background: rgba(31,29,25,.06); color: #3d352b;
  border: 1px solid rgba(31,29,25,.08);
}
.screen[data-theme="editorial"] figure.code {
  background: #efeae0; border: 1px solid #ddd6c7; border-radius: 5px;
}
.screen[data-theme="editorial"] figure.code figcaption {
  color: #665e52; border-bottom-color: #e2dcce;
}
.screen[data-theme="editorial"] figure.code pre { color: #2a2620; }
.screen[data-theme="editorial"] .card-footer {
  border-top-color: #e2dcce; color: #6e6659;
  font-family: "Songti SC", "Noto Serif SC", Georgia, serif;
}

/* Theme: ink (refined charcoal obsidian, muted warm ivory text) */
.stage[data-theme="ink"],
.stage.is-pc[data-theme="ink"] { background: #111317; color: #e8e4dc; }
.screen[data-theme="ink"],
.stage.is-pc .screen[data-theme="ink"] {
  background: #181a1f; color: #e8e4dc;
  box-shadow: 0 0 0 1px #272b33;
}
.screen[data-theme="ink"] header,
.stage.is-pc .screen[data-theme="ink"] header {
  background: #181a1f; border-bottom: 1px solid #262a32;
}
.screen[data-theme="ink"] .back,
.screen[data-theme="ink"] .more { color: #8a8f99; }
.screen[data-theme="ink"] .who { color: #f2efe9; letter-spacing: 0.01em; }
.screen[data-theme="ink"] .time { color: #7d838e; font-size: 11px; letter-spacing: 0.03em; }
.screen[data-theme="ink"] .av {
  border-radius: 6px; box-shadow: 0 0 0 1px rgba(255,255,255,.1); background-color: #252932;
}
.screen[data-theme="ink"] .bubble { border-radius: 8px; }
.screen[data-theme="ink"] .row.them .bubble {
  background: #20232a; border: 1px solid #2c3039; color: #e8e4dc;
}
.screen[data-theme="ink"] .row.me .bubble {
  background: #2b303a; border: 1px solid #3a404d; color: #f2efe9;
}
.screen[data-theme="ink"] .row.them .bubble:before,
.screen[data-theme="ink"] .row.me .bubble:after { display: none; }
.screen[data-theme="ink"] .bubble p.h { color: #f5f2ec; }
.screen[data-theme="ink"] .bubble blockquote {
  border-left: 2.5px solid #4a5160; background: rgba(255,255,255,.035); color: #b4b8c0;
}
.screen[data-theme="ink"] .bubble hr { border-top-color: #2d323b; }
.screen[data-theme="ink"] .bubble code {
  background: rgba(255,255,255,.08); color: #dfd8ca;
  border: 1px solid rgba(255,255,255,.07);
}
.screen[data-theme="ink"] figure.code {
  background: #131519; border: 1px solid #282c35; border-radius: 6px;
}
.screen[data-theme="ink"] figure.code figcaption {
  color: #838a96; border-bottom-color: #232730;
}
.screen[data-theme="ink"] figure.code pre { color: #dcd8ce; }
.screen[data-theme="ink"] .card-footer { border-top-color: #262a32; color: #7d838e; }
`.trim();

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

const CSS_URL_ESCAPE = {
  "'": "%27",
  '"': "%22",
  "(": "%28",
  ")": "%29",
  "\\": "%5C",
  "\r": "%0D",
  "\n": "%0A",
};

function cssUrl(url) {
  return `url('${String(url).replace(/['"()\\\r\n]/g, (c) => CSS_URL_ESCAPE[c])}')`;
}

function metricsFor(layout, contentWidth) {
  const base = METRICS[layout === "pc" ? "pc" : "phone"];
  if (!contentWidth) return base;
  return { ...base, contentWidth };
}

function cst(ms) {
  const d = new Date(ms + 8 * 3600 * 1000);
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    h: d.getUTCHours(),
    min: d.getUTCMinutes(),
  };
}

function clock(ms) {
  const p = cst(ms);
  let label;
  let h;
  if (p.h < 6) {
    label = "凌晨";
    h = p.h === 0 ? 12 : p.h;
  } else if (p.h < 12) {
    label = "上午";
    h = p.h;
  } else if (p.h < 13) {
    label = "中午";
    h = p.h;
  } else if (p.h < 18) {
    label = "下午";
    h = p.h - 12;
  } else {
    label = "晚上";
    h = p.h - 12;
  }
  return `${label}${h}:${String(p.min).padStart(2, "0")}`;
}

function formatGap(at, prev) {
  if (at == null) return null;
  const a = cst(at);
  if (prev == null) return `${a.m}月${a.day}日 ${clock(at)}`;
  const p = cst(prev);
  const sameDay = a.y === p.y && a.m === p.m && a.day === p.day;
  if (!sameDay || at - prev >= 5 * 60 * 1000) {
    return `${sameDay ? "" : `${a.m}月${a.day}日 `}${clock(at)}`;
  }
  return null;
}

function extractFences(text) {
  const slots = [];
  const clean = String(text).replace(/\u0000/g, "");
  const replaced = clean.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_, info, body) => {
    const key = `\u0000S${slots.length}\u0000`;
    slots.push({ info, body });
    return `\n${key}\n`;
  });
  return { replaced, slots };
}

function inline(raw) {
  const parts = String(raw).split(/`([^`]+)`/);
  let out = "";
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) out += `<code>${esc(parts[i])}</code>`;
    else out += esc(parts[i]).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  }
  return out;
}

const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;

function isSpecial(line) {
  return /^(#{1,6}\s+|[-*]\s+|\d+\.\s+|>\s?)/.test(line)
    || HR_RE.test(line)
    || /^\u0000S\d+\u0000$/.test(line.trim());
}

function citeCaption(info) {
  const trimmed = String(info || "").trim();
  if (!trimmed) return "";
  const cite = /^(\d+):(\d+):(.+)$/.exec(trimmed);
  if (cite) {
    const path = cite[3];
    const name = path.replace(/\\/g, "/").split("/").pop();
    return `<figcaption title="${esc(path)}">${esc(name)}<span>${esc(cite[1])}–${esc(cite[2])}</span></figcaption>`;
  }
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    return `<figcaption>${esc(trimmed)}</figcaption>`;
  }
  const lang = trimmed.split(/\s+/)[0];
  return `<figcaption class="code-lang"><span>${esc(lang)}</span></figcaption>`;
}

function renderText(text) {
  const { replaced, slots } = extractFences(String(text));
  const lines = replaced.replace(/\r\n/g, "\n").split("\n");
  const parts = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const slot = /^\u0000S(\d+)\u0000$/.exec(line.trim());
    if (slot) {
      const entry = slots[Number(slot[1])];
      if (entry) {
        parts.push(`<figure class="code">${citeCaption(entry.info)}<pre>${esc(entry.body.replace(/\s+$/, ""))}</pre></figure>`);
      }
      i += 1;
      continue;
    }
    if (HR_RE.test(line)) {
      parts.push("<hr/>");
      i += 1;
      continue;
    }
    if (/^>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^>\s?/, ""));
        i += 1;
      }
      const paras = [];
      let cur = [];
      for (const ql of qLines) {
        if (!ql.trim()) {
          if (cur.length) {
            paras.push(cur);
            cur = [];
          }
        } else {
          cur.push(ql);
        }
      }
      if (cur.length) paras.push(cur);
      if (paras.length) {
        parts.push(
          `<blockquote>${paras.map((p) => `<p>${p.map((x) => inline(x)).join("<br/>")}</p>`).join("")}</blockquote>`,
        );
      }
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      parts.push(`<p class="h">${inline(heading[2])}</p>`);
      i += 1;
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i])) {
        items.push(inline(lines[i].replace(/^[-*]\s+/, "")));
        i += 1;
      }
      parts.push(`<ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>`);
      continue;
    }
    if (/^\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i])) {
        items.push(inline(lines[i].replace(/^\d+\.\s+/, "")));
        i += 1;
      }
      parts.push(`<ol>${items.map((item) => `<li>${item}</li>`).join("")}</ol>`);
      continue;
    }
    const para = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !isSpecial(lines[i])) {
      para.push(lines[i]);
      i += 1;
    }
    parts.push(`<p>${para.map((x) => inline(x)).join("<br/>")}</p>`);
  }
  return parts.join("");
}

function charsPerLine(metrics) {
  return Math.max(8, Math.floor(metrics.contentWidth / metrics.font));
}

function wrappedLines(text, metrics) {
  const chars = charsPerLine(metrics);
  const n = [...String(text)].length;
  return Math.max(1, Math.ceil(n / chars));
}

function textHeight(text, metrics) {
  const { replaced, slots } = extractFences(String(text));
  const lines = replaced.replace(/\r\n/g, "\n").split("\n");
  let h = 0;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const slot = /^\u0000S(\d+)\u0000$/.exec(line.trim());
    if (slot) {
      const entry = slots[Number(slot[1])];
      if (entry) {
        const bodyLines = entry.body.replace(/\s+$/, "").split("\n");
        let codeH = 12;
        if (String(entry.info || "").trim()) codeH += metrics.codeCaption;
        for (const bl of bodyLines) codeH += metrics.codeLine * wrappedLines(bl, metrics);
        h += codeH + metrics.paraGap;
      }
      i += 1;
      continue;
    }
    if (HR_RE.test(line)) {
      h += 16 + metrics.paraGap;
      i += 1;
      continue;
    }
    if (/^>\s?/.test(line)) {
      let qLines = 0;
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        const body = lines[i].replace(/^>\s?/, "");
        if (body.trim()) qLines += wrappedLines(body, metrics);
        i += 1;
      }
      if (qLines) h += qLines * metrics.line + 8 + metrics.paraGap;
      continue;
    }
    if (/^#{1,6}\s+/.test(line)) {
      h += metrics.line + metrics.paraGap;
      i += 1;
      continue;
    }
    if (/^[-*]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
      const re = /^[-*]\s+/.test(line) ? /^[-*]\s+/ : /^\d+\.\s+/;
      while (i < lines.length && re.test(lines[i])) {
        h += metrics.line * wrappedLines(lines[i].replace(re, ""), metrics);
        i += 1;
      }
      h += metrics.paraGap;
      continue;
    }
    let para = 0;
    while (i < lines.length && lines[i].trim() && !isSpecial(lines[i])) {
      para += wrappedLines(lines[i], metrics);
      i += 1;
    }
    h += para * metrics.line + metrics.paraGap;
  }
  return h;
}

function rowHeight(text, metrics, showTime) {
  return metrics.bubblePad + textHeight(text, metrics) + metrics.rowGap + (showTime ? metrics.time : 0);
}

function splitChunks(text) {
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  const chunks = [];
  let cur = [];
  let fence = false;
  const push = () => {
    if (cur.length) chunks.push(cur.join("\n"));
    cur = [];
  };
  for (const line of lines) {
    if (line.startsWith("```")) {
      fence = !fence;
      cur.push(line);
      if (!fence) push();
      continue;
    }
    if (!fence && !line.trim() && cur.length) {
      push();
      continue;
    }
    cur.push(line);
  }
  push();
  return chunks.length ? chunks : [String(text)];
}

function cutLine(line, metrics, limit) {
  const chars = charsPerLine(metrics);
  const maxLines = Math.max(1, Math.floor(limit / metrics.line) - 1);
  const size = Math.max(chars, chars * maxLines);
  const arr = [...line];
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size).join(""));
  return out.length ? out : [line];
}

function hardSplit(chunk, metrics, limit) {
  const fence = chunk.match(/^```([^\n]*)\n([\s\S]*?)\n?```$/);
  if (fence) {
    const info = fence[1];
    const bodyLines = fence[2].split("\n");
    const pieces = [];
    let cur = [];
    const wrap = (ls) => `\`\`\`${info}\n${ls.join("\n")}\n\`\`\``;
    for (const line of bodyLines) {
      const bits = textHeight(line, metrics) > limit ? cutLine(line, metrics, limit) : [line];
      for (const bit of bits) {
        const trial = wrap([...cur, bit]);
        if (cur.length && textHeight(trial, metrics) > limit) {
          pieces.push(wrap(cur));
          cur = [bit];
        } else cur.push(bit);
      }
    }
    if (cur.length) pieces.push(wrap(cur));
    return pieces.length ? pieces : [chunk];
  }
  const lines = chunk.split("\n");
  const pieces = [];
  let cur = [];
  for (const line of lines) {
    const bits = textHeight(line, metrics) > limit ? cutLine(line, metrics, limit) : [line];
    for (const bit of bits) {
      const trial = [...cur, bit].join("\n");
      if (cur.length && textHeight(trial, metrics) > limit) {
        pieces.push(cur.join("\n"));
        cur = [bit];
      } else cur.push(bit);
    }
  }
  if (cur.length) pieces.push(cur.join("\n"));
  return pieces.length ? pieces : [chunk];
}

function fitPieces(text, metrics, budget) {
  const limit = budget - metrics.bubblePad - metrics.rowGap - metrics.time;
  if (textHeight(text, metrics) <= limit) return [text];
  const groups = [];
  let cur = [];
  const flush = () => {
    if (cur.length) groups.push(cur.join("\n\n"));
    cur = [];
  };
  for (const chunk of splitChunks(text)) {
    const bits = textHeight(chunk, metrics) > limit ? hardSplit(chunk, metrics, limit) : [chunk];
    for (const bit of bits) {
      const trial = [...cur, bit].join("\n\n");
      if (cur.length && textHeight(trial, metrics) > limit) flush();
      cur.push(bit);
    }
  }
  flush();
  return groups.length ? groups : [text];
}

export function paginate(messages, opts = {}) {
  const layout = opts.layout === "pc" ? "pc" : "phone";
  const pageMax = opts.pageMax || PAGE_MAX;
  const metrics = metricsFor(layout, opts.contentWidth);
  const footerHeight = String(opts.footer || "").trim() ? metrics.footer : 0;
  const chrome = metrics.header + metrics.mainPad + footerHeight;
  const budget = pageMax - chrome;
  const pages = [];
  let cur = [];
  let used = 0;
  let prevAt = null;
  const flush = () => {
    if (!cur.length) return;
    pages.push({ messages: cur, height: chrome + used });
    cur = [];
    used = 0;
  };
  for (const msg of messages) {
    const pieces = fitPieces(msg.text, metrics, budget);
    pieces.forEach((text, index) => {
      const at = msg.at;
      let showTime = cur.length === 0 ? at != null : index === 0 && formatGap(at, prevAt) != null;
      let h = rowHeight(text, metrics, showTime);
      if (cur.length && (h > budget || used + h > budget)) {
        flush();
        showTime = at != null;
        h = rowHeight(text, metrics, showTime);
      }
      cur.push({ ...msg, text, at, part: index });
      used += h;
      if (at != null) prevAt = at;
      if (h > budget) flush();
    });
  }
  flush();
  return pages;
}

function textBlocks(content) {
  if (typeof content === "string") return content.trim() ? [content] : [];
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const block of content) {
    if (typeof block === "string") {
      if (block.trim()) out.push(block);
      continue;
    }
    if (!block || typeof block !== "object") continue;
    if ((block.type === "text" || block.type === "input_text" || block.type === "output_text") && String(block.text || "").trim()) {
      out.push(block.text);
    } else if (!block.type && typeof block.text === "string" && block.text.trim()) {
      out.push(block.text);
    } else if (block.type === "image" || block.type === "image_url" || block.inlineData) {
      out.push("[图片]");
    }
  }
  return out;
}

function activeChain(entries) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  let cur = entries.length ? entries[entries.length - 1] : null;
  const chain = [];
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : null;
  }
  chain.reverse();
  return chain;
}

function contactName(chain) {
  let model = "";
  for (const entry of chain) {
    if (entry.type === "model_change" && entry.model) model = String(entry.model);
  }
  let leaf = model.split("/").pop() || "";
  leaf = leaf.replace(/-\d.*$/, "");
  if (!leaf) return "助手";
  return leaf[0].toUpperCase() + leaf.slice(1);
}

function readRecords(text) {
  const raw = String(text).trim();
  if (!raw) return [];
  if (raw[0] === "[" || raw[0] === "{") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((item) => item && typeof item === "object" && !Array.isArray(item));
      }
      if (parsed && typeof parsed === "object") return [parsed];
    } catch {
      // A JSONL file also starts with "{".
    }
  }
  const records = [];
  for (const line of String(text).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) records.push(obj);
    } catch {
      // Ignore a broken line and keep the rest of the transcript.
    }
  }
  return records;
}

function stamp(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === "string" && value) {
    const at = Date.parse(value);
    return Number.isNaN(at) ? null : at;
  }
  return null;
}

function displayName(model, fallback) {
  const leaf = String(model || "").split("/").pop();
  if (/claude/i.test(leaf)) return "Claude";
  if (/gemini/i.test(leaf)) return "Gemini";
  if (/^(?:gpt|o1|o3|o4|codex)/i.test(leaf)) return "GPT";
  if (/grok/i.test(leaf)) return "Grok";
  if (/qwen/i.test(leaf)) return "Qwen";
  if (/kimi/i.test(leaf)) return "Kimi";
  if (!leaf) return fallback;
  return contactName([{ type: "model_change", model: leaf }]);
}

function linkedChain(entries, idKey, parentKey) {
  if (!entries.some((entry) => entry[parentKey])) return entries;
  const byId = new Map();
  for (const entry of entries) {
    if (entry[idKey]) byId.set(entry[idKey], entry);
  }
  let cur = entries[entries.length - 1];
  const chain = [];
  const seen = new Set();
  while (cur && cur[idKey] && !seen.has(cur[idKey])) {
    seen.add(cur[idKey]);
    chain.push(cur);
    cur = cur[parentKey] ? byId.get(cur[parentKey]) : null;
  }
  chain.reverse();
  return chain.length ? chain : entries;
}

function sideOf(value) {
  const s = String(value || "").trim().toLowerCase();
  if (s === "me" || s === "user" || s === "human" || s === "user_message") return "me";
  if (s === "them" || s === "assistant" || s === "agent" || s === "model" || s === "assistant_message" || s === "agent_message") {
    return "them";
  }
  return "";
}

function unwrapPaseoRecords(records) {
  if (records.length === 1) {
    const root = records[0];
    const list = Array.isArray(root.messages)
      ? root.messages
      : Array.isArray(root.timeline)
        ? root.timeline
        : Array.isArray(root.items)
          ? root.items
          : null;
    if (list) {
      return {
        meta: root,
        items: list.filter((item) => item && typeof item === "object" && !Array.isArray(item)),
      };
    }
  }
  return { meta: null, items: records };
}

function isPaseoMessageItem(record) {
  if (!record || typeof record !== "object") return false;
  const side = sideOf(record.side || record.role || record.author || record.type || record.kind);
  if (!side) return false;
  return (
    typeof record.text === "string"
    || typeof record.content === "string"
    || Array.isArray(record.content)
    || Array.isArray(record.parts)
    || (record.payload && typeof record.payload === "object" && (typeof record.payload.text === "string" || typeof record.payload.content === "string" || Array.isArray(record.payload.content)))
  );
}

export function detectFormat(text) {
  const records = readRecords(text).slice(0, 40);
  if (!records.length) return null;
  if (records.some((record) => record.payload && ["session_meta", "response_item", "event_msg", "turn_context"].includes(record.type))) {
    return "codex";
  }
  if (records.some((record) => typeof record.params?.update?.sessionUpdate === "string")) return "grok";
  if (records.some((record) => (record.type === "user" || record.type === "assistant") && record.message && (record.uuid || record.parentUuid || record.sessionId))) {
    return "claude";
  }
  if (records.some((record) => record.type === "session" || (record.type === "message" && record.message && typeof record.message === "object") || record.type === "model_change")) {
    return "omp";
  }
  const { items } = unwrapPaseoRecords(records);
  if (items.some((record) => isPaseoMessageItem(record))) return "paseo";
  return null;
}

function parseOmp(records) {
  const entries = records.filter((record) => record.type !== "session" && record.type !== "title" && record.id);
  const chain = activeChain(entries);
  const messages = [];
  let model = "";
  for (const entry of chain) {
    if (entry.type === "model_change" && entry.model) model = String(entry.model);
    if (entry.type !== "message") continue;
    const msg = entry.message || {};
    let side;
    if (msg.role === "user") {
      if (msg.attribution != null && msg.attribution !== "user") continue;
      side = "me";
    } else if (msg.role === "assistant") {
      side = "them";
    } else continue;
    const body = textBlocks(msg.content).join("\n").trim();
    if (!body || body.startsWith("<system")) continue;
    messages.push({ id: entry.id, side, text: body, at: stamp(entry.timestamp) });
  }
  return { format: "omp", contactName: contactName(chain), model, messages };
}

function parseClaude(records) {
  const chain = linkedChain(records.filter((record) => record.uuid), "uuid", "parentUuid");
  const messages = [];
  let model = "";
  for (const entry of chain) {
    if (entry.type !== "user" && entry.type !== "assistant") continue;
    if (entry.isMeta) continue;
    const msg = entry.message || {};
    if (msg.model) model = msg.model;
    const side = entry.type === "user" ? "me" : "them";
    const body = textBlocks(msg.content).join("\n").trim();
    if (!body || body.startsWith("<system")) continue;
    messages.push({ id: entry.uuid, side, text: body, at: stamp(entry.timestamp) });
  }
  return { format: "claude", contactName: displayName(model, "Claude"), model, messages };
}

const CODEX_SKIP = /^(<environment_context\b|<user_instructions\b|<permissions_instructions\b|<collaboration_mode\b|<skills_instructions\b|<agent_skills\b|<available_skills\b)/;

function codexText(content) {
  const parts = [];
  for (const block of Array.isArray(content) ? content : []) {
    if (!block || (block.type !== "input_text" && block.type !== "output_text" && block.type !== "text")) continue;
    let text = String(block.text || "").trim();
    const query = text.match(/^<user_query>\s*([\s\S]*?)\s*<\/user_query>$/);
    if (query) text = query[1].trim();
    if (!text || CODEX_SKIP.test(text)) continue;
    parts.push(text);
  }
  return parts.join("\n").trim();
}

function parseCodex(records) {
  const messages = [];
  let model = "";
  for (const record of records) {
    const payload = record.payload;
    if (!payload || typeof payload !== "object") continue;
    if (record.type === "turn_context" && payload.model) model = payload.model;
    if (record.type !== "response_item" || payload.type !== "message") continue;
    if (payload.role !== "user" && payload.role !== "assistant") continue;
    const body = codexText(payload.content);
    if (!body) continue;
    messages.push({
      id: payload.id || `codex-${messages.length}`,
      side: payload.role === "user" ? "me" : "them",
      text: body,
      at: stamp(record.timestamp),
    });
  }
  if (!messages.length) {
    for (const record of records) {
      const payload = record.payload;
      if (record.type !== "event_msg" || !payload) continue;
      const side = payload.type === "user_message" ? "me" : payload.type === "agent_message" ? "them" : "";
      if (!side) continue;
      const body = codexText([{ type: "text", text: payload.message }]);
      if (!body) continue;
      messages.push({ id: `codex-event-${messages.length}`, side, text: body, at: stamp(record.timestamp) });
    }
  }
  return { format: "codex", contactName: displayName(model, "Codex"), model, messages };
}

const GROK_SIDE = { user_message_chunk: "me", agent_message_chunk: "them" };

function grokPiece(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(grokPiece).join("");
  if (content && typeof content === "object" && content.type === "text") return String(content.text || "");
  return "";
}

function parseGrok(records) {
  const messages = [];
  let current = null;
  const flush = () => {
    if (!current) return;
    const text = current.text.trim();
    if (text) messages.push({ id: `grok-${messages.length}`, side: current.side, text, at: current.at });
    current = null;
  };
  for (const record of records) {
    const update = record.params?.update;
    const side = GROK_SIDE[update?.sessionUpdate];
    if (!side) continue;
    const piece = grokPiece(update.content);
    if (!piece) continue;
    const meta = record.params?._meta || update?._meta || {};
    const key = side === "them" ? meta.promptId || "" : meta.promptIndex != null ? String(meta.promptIndex) : meta.promptId || "";
    if (current && current.side === side && current.key === key) current.text += piece;
    else {
      flush();
      current = { side, key, text: piece, at: stamp(record.timestamp) };
    }
  }
  flush();
  return { format: "grok", contactName: "Grok", model: "grok", messages };
}

function extractBody(record) {
  if (typeof record.text === "string" && record.text.trim()) return record.text.trim();
  const fromContent = textBlocks(record.content).join("\n").trim();
  if (fromContent) return fromContent;
  const fromParts = textBlocks(record.parts).join("\n").trim();
  if (fromParts) return fromParts;
  if (record.payload && typeof record.payload === "object") {
    if (typeof record.payload.text === "string" && record.payload.text.trim()) return record.payload.text.trim();
    const fromPayload = textBlocks(record.payload.content).join("\n").trim();
    if (fromPayload) return fromPayload;
  }
  return "";
}

function parsePaseo(records) {
  const { meta, items } = unwrapPaseoRecords(records);
  const messages = [];
  let model = String(meta?.model || meta?.agent?.model || "");
  let explicitName = String(meta?.contactName || meta?.agent?.name || "").trim();

  for (const record of items) {
    if (!record || typeof record !== "object") continue;
    if (record.model) model = String(record.model);
    if (record.contactName && !explicitName) explicitName = String(record.contactName).trim();
    const kind = String(record.type || record.kind || "").toLowerCase();
    if (["thought", "thinking", "reasoning", "tool_call", "tool_result", "tool_use", "system", "status", "permission"].includes(kind)) {
      continue;
    }
    if (record.isMeta || record.isThought) continue;
    const side = sideOf(record.side || record.role || record.author || record.type || record.kind);
    if (!side) continue;
    const body = extractBody(record);
    if (!body || body.startsWith("<system")) continue;
    const at = stamp(record.timestamp ?? record.at ?? record.createdAt ?? record.time);
    messages.push({
      id: record.id || `paseo-${messages.length}`,
      side,
      text: body,
      at,
    });
  }

  const resolvedName = explicitName || displayName(model, "助手");
  return { format: "paseo", contactName: resolvedName, model, messages };
}

const PARSERS = {
  omp: parseOmp,
  claude: parseClaude,
  codex: parseCodex,
  grok: parseGrok,
  paseo: parsePaseo,
  antigravity: parsePaseo,
};

export function parseSession(text, format = "omp") {
  const id = format === "auto" ? detectFormat(text) : format;
  const parse = PARSERS[id];
  if (!parse) throw new Error(id ? "不支持这种会话格式" : "认不出这是哪种会话");
  const parsed = parse(readRecords(text));
  if (!parsed.messages.length) throw new Error("没有可展示的用户或助手正文");
  return parsed;
}

export function normalizeMessages(messages) {
  if (!Array.isArray(messages)) return [];
  const out = [];
  for (let i = 0; i < messages.length; i++) {
    const item = messages[i];
    if (!item || typeof item !== "object") continue;
    const side = sideOf(item.side || item.role || item.author);
    if (!side) continue;
    const body = extractBody(item);
    if (!body) continue;
    out.push({
      id: item.id != null ? String(item.id) : `msg-${out.length}`,
      side,
      text: body,
      at: stamp(item.timestamp ?? item.at ?? item.createdAt),
    });
  }
  return out;
}

export function renderScreen(messages, opts = {}) {
  const name = opts.contactName || "助手";
  const theme = normalizeTheme(opts.theme);
  const footer = String(opts.footer || "").trim();
  const avatars = {
    me: opts.avatars?.me || DEFAULT_ME,
    them: opts.avatars?.them || DEFAULT_THEM,
  };
  let prev = null;
  const body = [];
  messages.forEach((msg, index) => {
    const label = index === 0
      ? (msg.at != null ? `${cst(msg.at).m}月${cst(msg.at).day}日 ${clock(msg.at)}` : null)
      : formatGap(msg.at, prev);
    if (msg.at != null) prev = msg.at;
    if (label) body.push(`<div class="time">${esc(label)}</div>`);
    const side = msg.side === "me" ? "me" : "them";
    body.push(
      `<div class="row ${side}">` +
        `<div class="av ${side}" style="background-image:${esc(cssUrl(avatars[side]))}"></div>` +
        `<div class="bubble">${renderText(msg.text)}</div>` +
        `</div>`,
    );
  });
  const footerHtml = footer ? `<footer class="card-footer">${esc(footer)}</footer>` : "";
  return (
    `<div class="screen" data-theme="${theme}">` +
    `<header><div class="back">‹</div>` +
    `<div class="av them head-av" style="background-image:${esc(cssUrl(avatars.them))}"></div>` +
    `<div class="who">${esc(name)}</div><div class="more">···</div></header>` +
    `<main>${body.join("\n")}</main>${footerHtml}</div>`
  );
}

export function renderDocument(opts) {
  const layout = opts.layout || "auto";
  const theme = normalizeTheme(opts.theme);
  const stageClass = layout === "pc" ? "stage is-pc" : "stage";
  const sheets = (opts.pages || []).map((page) => `<div class="sheet">${renderScreen(page.messages, { ...opts, theme })}</div>`).join("\n");
  const auto = layout === "auto"
    ? `<script>function sync(){var s=document.querySelector(".stage");if(s)s.classList.toggle("is-pc",innerWidth>=760)}sync();addEventListener("resize",sync);</script>`
    : "";
  const title = `与 ${esc(opts.contactName || "助手")} 的聊天`;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${CHAT_CSS}</style>
</head>
<body style="margin:0">
<div class="${stageClass}" data-theme="${theme}">
${sheets}
</div>
${auto}
</body>
</html>
`;
}

export function renderMessages(messages, opts = {}) {
  const normalized = normalizeMessages(messages);
  const layout = ["phone", "pc", "auto"].includes(opts.layout) ? opts.layout : "auto";
  const theme = normalizeTheme(opts.theme);
  const footer = String(opts.footer || "").trim();
  const contact = opts.contactName || (opts.model ? displayName(opts.model, "助手") : "助手");
  const avatars = {
    me: opts.avatars?.me || DEFAULT_ME,
    them: opts.avatars?.them || (opts.model ? resolvePresetAvatar(opts.model) : DEFAULT_THEM),
  };
  const pageLayout = layout === "pc" ? "pc" : "phone";
  const pages = paginate(normalized, {
    layout: pageLayout,
    pageMax: opts.pageMax,
    contentWidth: opts.contentWidth,
    footer,
  });
  const html = renderDocument({
    contactName: contact,
    pages,
    layout,
    theme,
    avatars,
    footer,
  });
  return {
    html,
    pages,
    messages: normalized,
    contactName: contact,
    layout,
    theme,
  };
}
