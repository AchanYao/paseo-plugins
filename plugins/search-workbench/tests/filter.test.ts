import { describe, expect, it } from "vitest";
import type { SearchResultItem } from "../shared/contract.js";
import {
  computePresetCounts,
  executeSearchQuery,
  shouldShowArchivedWorkspaceNotice,
} from "../shared/filter.js";
import { parseSearchQuery } from "../shared/query.js";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");

function makeDoc(overrides: Partial<SearchResultItem> & { id: string }): SearchResultItem {
  return {
    entityType: "agent",
    lifecycle: "active",
    title: "Untitled",
    projectKey: "prj_folio",
    projectName: "folio",
    workspaceId: "ws-1",
    workspaceName: "folio-main",
    branch: "main",
    provider: "antigravity",
    model: "gemini-4-neon",
    rawStatus: "idle",
    statusBuckets: ["idle"],
    requiresAttention: false,
    attentionReason: null,
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-22T10:00:00.000Z",
    archivedAt: null,
    latestAgentId: null,
    latestAgentTitle: null,
    agentCount: 0,
    archiveSource: "live",
    ...overrides,
  };
}

const SAMPLE_DOCS: SearchResultItem[] = [
  makeDoc({
    id: "ag-1",
    title: "新增 Paseo 多条件类别搜索插件",
    lifecycle: "active",
    rawStatus: "running",
    statusBuckets: ["running"],
    projectKey: "prj_paseo_plugins",
    projectName: "paseo-plugins",
    branch: "feat/search-workbench",
    provider: "antigravity",
    model: "gemini-4-neon",
    updatedAt: "2026-12-22T11:50:00.000Z",
  }),
  makeDoc({
    id: "ag-2",
    title: "修复 Paseo 中文搜索分词回归",
    lifecycle: "archived",
    rawStatus: "error",
    statusBuckets: ["error"],
    projectKey: "prj_folio",
    projectName: "folio",
    branch: "fix/cjk-split",
    provider: "codex",
    model: "gpt-5",
    updatedAt: "2026-12-20T09:00:00.000Z",
    archivedAt: "2026-12-20T09:05:00.000Z",
  }),
  makeDoc({
    id: "ag-3",
    title: "后台索引同步任务",
    lifecycle: "background",
    rawStatus: "idle",
    statusBuckets: ["idle", "attention"],
    requiresAttention: true,
    attentionReason: "permission",
    projectKey: "prj_folio",
    projectName: "folio",
    branch: "main",
    provider: "claude",
    model: "claude-4.5-sonnet",
    updatedAt: "2026-12-10T09:00:00.000Z",
  }),
  makeDoc({
    id: "ws-active",
    entityType: "workspace",
    title: "paseo-plugins-main",
    lifecycle: "active",
    rawStatus: "needs_input",
    statusBuckets: ["attention"],
    requiresAttention: true,
    projectKey: "prj_paseo_plugins",
    projectName: "paseo-plugins",
    workspaceId: "ws-active",
    workspaceName: "paseo-plugins-main",
    branch: "main",
    provider: null,
    model: null,
    agentCount: 2,
    latestAgentId: "ag-1",
    latestAgentTitle: "新增 Paseo 多条件类别搜索插件",
    updatedAt: "2026-12-22T11:00:00.000Z",
  }),
  makeDoc({
    id: "ws-archived",
    entityType: "workspace",
    title: "folio-v5kn9p4d (Paseo 搜索归档)",
    lifecycle: "archived",
    rawStatus: "done",
    statusBuckets: ["idle"],
    projectKey: "prj_folio",
    projectName: "folio",
    workspaceId: "ws-archived",
    workspaceName: "folio-v5kn9p4d",
    branch: "feat/search-workbench",
    provider: null,
    model: null,
    agentCount: 3,
    latestAgentId: "ag-2",
    latestAgentTitle: "修复 Paseo 中文搜索分词回归",
    updatedAt: "2026-12-19T08:00:00.000Z",
    archivedAt: "2026-12-19T08:00:00.000Z",
    archiveSource: "agent_derived",
  }),
];

describe("executeSearchQuery — multi-criteria & disjunctive faceting", () => {
  it("applies OR within a dimension and AND across dimensions", () => {
    const res = executeSearchQuery(SAMPLE_DOCS, {
      query: "project:folio project:paseo-plugins state:archived paseo搜索",
      sort: "updated_desc",
      offset: 0,
      limit: 50,
      nowMs: NOW,
    });
    expect(res.items.map((i) => i.id)).toEqual(["ag-2", "ws-archived"]);
    expect(res.totalMatches).toBe(2);
    expect(res.matchedAgents).toBe(1);
    expect(res.matchedWorkspaces).toBe(1);
  });

  it("computes disjunctive facet counts so sibling choices do not drop to zero", () => {
    const res = executeSearchQuery(SAMPLE_DOCS, {
      query: "project:folio",
      sort: "updated_desc",
      offset: 0,
      limit: 50,
      nowMs: NOW,
    });
    expect(res.totalMatches).toBe(3);
    const paseoPluginsBucket = res.facets.projects.find((b) => b.value === "paseo-plugins");
    const folioBucket = res.facets.projects.find((b) => b.value === "folio");
    expect(folioBucket?.count).toBe(3);
    expect(paseoPluginsBucket?.count).toBe(2);
  });

  it("filters by time range accurately and computes updatedAllCount", () => {
    const res = executeSearchQuery(SAMPLE_DOCS, {
      query: "updated:24h",
      sort: "updated_desc",
      offset: 0,
      limit: 50,
      nowMs: NOW,
    });
    expect(res.items.map((i) => i.id)).toEqual(["ag-1", "ws-active"]);
    expect(res.facets.updatedAllCount).toBe(5);
    expect(res.facets.updated.find((u) => u.value === "7d")?.count).toBe(4);
  });

  it("supports both bucket statuses and raw workspace statuses", () => {
    const bucketRes = executeSearchQuery(SAMPLE_DOCS, {
      query: "status:attention",
      sort: "updated_desc",
      offset: 0,
      limit: 50,
      nowMs: NOW,
    });
    expect(bucketRes.items.map((i) => i.id).sort()).toEqual(["ag-3", "ws-active"]);

    const rawRes = executeSearchQuery(SAMPLE_DOCS, {
      query: "status:needs_input",
      sort: "updated_desc",
      offset: 0,
      limit: 50,
      nowMs: NOW,
    });
    expect(rawRes.items.map((i) => i.id)).toEqual(["ws-active"]);
  });

  it("supports sorting by title_asc and paginates accurately", () => {
    const page1 = executeSearchQuery(SAMPLE_DOCS, {
      query: "",
      sort: "title_asc",
      offset: 0,
      limit: 2,
      nowMs: NOW,
    });
    const page2 = executeSearchQuery(SAMPLE_DOCS, {
      query: "",
      sort: "title_asc",
      offset: 2,
      limit: 2,
      nowMs: NOW,
    });
    expect(page1.items.length).toBe(2);
    expect(page1.hasMore).toBe(true);
    expect(page2.items.length).toBe(2);
    expect(page2.hasMore).toBe(true);
    expect(new Set([...page1.items, ...page2.items].map((i) => i.id)).size).toBe(4);
  });

  it("computes presetCounts across entire dataset", () => {
    const counts = computePresetCounts(SAMPLE_DOCS, NOW);
    expect(counts).toEqual({
      all: 5,
      activeAgents: 1,
      archived7d: 2,
      attentionOrRunning: 2,
    });
  });

  it("shows archived workspace boundary notice only when archived workspaces are in scope", () => {
    expect(shouldShowArchivedWorkspaceNotice(parseSearchQuery(""))).toBe(true);
    expect(shouldShowArchivedWorkspaceNotice(parseSearchQuery("state:archived"))).toBe(true);
    expect(shouldShowArchivedWorkspaceNotice(parseSearchQuery("type:workspace state:archived"))).toBe(true);
    expect(shouldShowArchivedWorkspaceNotice(parseSearchQuery("type:agent state:archived"))).toBe(false);
    expect(shouldShowArchivedWorkspaceNotice(parseSearchQuery("state:active"))).toBe(false);
    expect(shouldShowArchivedWorkspaceNotice(parseSearchQuery("type:workspace state:active"))).toBe(false);
    expect(shouldShowArchivedWorkspaceNotice(parseSearchQuery("provider:codex"))).toBe(false);
    expect(shouldShowArchivedWorkspaceNotice(parseSearchQuery("model:gpt-5"))).toBe(false);
  });

  it("resolves projectKey filters onto the canonical projectName bucket without ghost 0-count buckets", () => {
    const res = executeSearchQuery(SAMPLE_DOCS, {
      query: "project:prj_folio",
      sort: "updated_desc",
      offset: 0,
      limit: 50,
      nowMs: NOW,
    });
    expect(res.totalMatches).toBe(3);
    expect(res.facets.projects.find((b) => b.value === "prj_folio")).toBeUndefined();
    expect(res.facets.projects.find((b) => b.value === "folio")?.count).toBe(3);
  });

  it("matches full-width characters and considers archivedAt consistently for archived agents in updated:7d", () => {
    const docs: SearchResultItem[] = [
      makeDoc({
        id: "ag-fw",
        lifecycle: "archived",
        projectName: "Ｆｏｌｉｏ项目",
        branch: "feat/ＡＢＣ",
        updatedAt: "2026-10-01T00:00:00.000Z",
        archivedAt: "2026-12-21T10:00:00.000Z",
      }),
    ];
    const res = executeSearchQuery(docs, {
      query: "project:Folio项目 branch:feat/abc updated:7d",
      sort: "updated_desc",
      offset: 0,
      limit: 50,
      nowMs: NOW,
    });
    expect(res.totalMatches).toBe(1);
    expect(res.presetCounts.archived7d).toBe(1);
  });

  it("filters and paginates 3500 documents accurately", () => {
    const big: SearchResultItem[] = [];
    for (let i = 0; i < 3500; i += 1) {
      big.push(
        makeDoc({
          id: `doc-${i}`,
          entityType: i % 3 === 0 ? "workspace" : "agent",
          lifecycle: i % 10 === 0 ? "active" : "archived",
          title: `任务 ${i} Paseo 搜索性能验证`,
          projectKey: `prj_${i % 12}`,
          projectName: `project-${i % 12}`,
          branch: `feat/branch-${i % 30}`,
          provider: i % 3 === 0 ? null : i % 2 === 0 ? "antigravity" : "codex",
          model: i % 3 === 0 ? null : i % 2 === 0 ? "gemini-4-neon" : "gpt-5",
          updatedAt: new Date(NOW - i * 3_600_000).toISOString(),
        }),
      );
    }
    const res = executeSearchQuery(big, {
      query: "state:archived project:project-3 paseo搜索",
      sort: "updated_desc",
      offset: 0,
      limit: 50,
      nowMs: NOW,
    });
    expect(res.items.length).toBe(50);
    expect(res.totalMatches).toBeGreaterThan(200);
    expect(res.hasMore).toBe(true);
  });
});
