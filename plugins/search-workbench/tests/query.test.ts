import { describe, expect, it } from "vitest";
import {
  buildActiveFilterPills,
  countActiveFilterDimensions,
  normalizeInputText,
  parseSearchQuery,
  serializeSearchQuery,
  splitHighlightSegments,
  tokenizeKeywordText,
} from "../shared/query.js";

describe("normalizeInputText & tokenizeKeywordText", () => {
  it("normalizes full-width ASCII, colons, spaces, and CJK quotes", () => {
    expect(normalizeInputText("ｔｙｐｅ：ａｇｅｎｔ　ｓｔａｔｅ：ａｒｃｈｉｖｅｄ")).toBe(
      "type:agent state:archived",
    );
    expect(normalizeInputText("“多条件 搜索”")).toBe('"多条件 搜索"');
  });

  it("splits mixed CJK and Latin/digit tokens at script boundaries", () => {
    expect(tokenizeKeywordText("paseo搜索")).toEqual(["paseo", "搜索"]);
    expect(tokenizeKeywordText("中文2026测试v2")).toEqual(["中文", "2026", "测试", "v2"]);
    expect(tokenizeKeywordText("folio-v5kn9p4d 归档")).toEqual(["folio-v5kn9p4d", "归档"]);
  });
});

describe("parseSearchQuery & serializeSearchQuery", () => {
  it("parses structured tokens, full-width colons, aliases, and mixed CJK keywords", () => {
    const parsed = parseSearchQuery(
      "type:agent type：ws state：archived project:folio updated:7d status:error provider:antigravity model:gemini-4-neon branch:feat/search paseo搜索",
    );
    expect(parsed).toEqual({
      types: ["agent", "workspace"],
      states: ["archived"],
      updated: "7d",
      projects: ["folio"],
      statuses: ["error"],
      providers: ["antigravity"],
      models: ["gemini-4-neon"],
      branches: ["feat/search"],
      keywords: ["paseo", "搜索"],
    });
  });

  it("preserves quoted phrases and quoted project/branch names", () => {
    const parsed = parseSearchQuery('project:"My App" branch:"feat/a b" "exact phrase"');
    expect(parsed.projects).toEqual(["My App"]);
    expect(parsed.branches).toEqual(["feat/a b"]);
    expect(parsed.keywords).toEqual(["exact phrase"]);

    const serialized = serializeSearchQuery(parsed);
    expect(serialized).toBe('project:"My App" branch:"feat/a b" "exact phrase"');
    expect(parseSearchQuery(serialized)).toEqual(parsed);
  });

  it("round-trips filters cleanly and deduplicates repeated filters", () => {
    const parsed = parseSearchQuery(
      "type:agent type:agent state:active state:archived updated:24h updated:30d project:folio project:FOLIO",
    );
    expect(parsed.types).toEqual(["agent"]);
    expect(parsed.states).toEqual(["active", "archived"]);
    expect(parsed.updated).toBe("30d");
    expect(parsed.projects).toEqual(["folio"]);

    const serialized = serializeSearchQuery(parsed);
    expect(serialized).toBe("type:agent state:active state:archived updated:30d project:folio");
    expect(parseSearchQuery(serialized)).toEqual(parsed);
  });

  it("treats unknown key:value patterns as free keywords rather than dropping them", () => {
    const parsed = parseSearchQuery("http://localhost:3000 foo:bar");
    expect(parsed.keywords).toEqual(["http://localhost:3000", "foo:bar"]);
  });

  it("preserves whole-quoted filter-like literals and mixed-script quoted keywords across round-trips", () => {
    const parsedLiteral = parseSearchQuery('"type:agent" "paseo搜索"');
    expect(parsedLiteral.types).toEqual([]);
    expect(parsedLiteral.keywords).toEqual(["type:agent", "paseo搜索"]);

    const serialized = serializeSearchQuery(parsedLiteral);
    expect(serialized).toBe('"type:agent" "paseo搜索"');
    expect(parseSearchQuery(serialized)).toEqual(parsedLiteral);
  });

  it("round-trips Windows paths with trailing backslashes and spaces without swallowing subsequent tokens", () => {
    const input = parseSearchQuery('project:"C:\\\\My Folder\\\\" state:archived');
    expect(input.projects).toEqual(["C:\\My Folder\\"]);
    expect(input.states).toEqual(["archived"]);

    const serialized = serializeSearchQuery(input);
    expect(serialized).toBe('state:archived project:"C:\\\\My Folder\\\\"');
    expect(parseSearchQuery(serialized)).toEqual(input);
  });

  it("splits punctuation at CJK/Latin boundaries cleanly without leaving stray hyphens or parens", () => {
    expect(tokenizeKeywordText("paseo-搜索")).toEqual(["paseo", "搜索"]);
    expect(tokenizeKeywordText("搜索(v2)")).toEqual(["搜索", "v2"]);
    expect(tokenizeKeywordText("中文、English，测试")).toEqual(["中文", "English", "测试"]);
  });

  it("counts provider and model as distinct active filter dimensions", () => {
    const parsed = parseSearchQuery("provider:antigravity model:gemini-4-neon");
    expect(countActiveFilterDimensions(parsed)).toBe(2);
  });
});

describe("buildActiveFilterPills & splitHighlightSegments", () => {
  it("builds removable pills matching active dimensions", () => {
    const parsed = parseSearchQuery("type:agent type:workspace state:archived project:folio updated:7d paseo搜索");
    const pills = buildActiveFilterPills(parsed);
    expect(pills.map((p) => p.kind)).toEqual(["types", "states", "project", "updated", "keywords"]);
    expect(pills[4]?.label).toContain("paseo");
    expect(pills[4]?.label).toContain("搜索");
  });

  it("splits text into highlighted and plain segments case-insensitively", () => {
    const segments = splitHighlightSegments("新增 Paseo 多条件搜索插件", ["paseo", "搜索"]);
    expect(segments).toEqual([
      { text: "新增 ", matched: false },
      { text: "Paseo", matched: true },
      { text: " 多条件", matched: false },
      { text: "搜索", matched: true },
      { text: "插件", matched: false },
    ]);
  });
});
