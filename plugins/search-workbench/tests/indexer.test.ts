import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SearchIndexService, type PaseoSearchApiLike } from "../server/indexer.js";
import { ArchivedWorkspaceStore } from "../server/storage.js";

function createMockPaseo(options?: {
  workspacesPages?: Array<{ entries: unknown[]; nextCursor?: string | null; hasMore?: boolean }>;
  agentsPages?: Array<{ entries: unknown[]; nextCursor?: string | null; hasMore?: boolean }>;
  failWith?: Error;
}): {
  paseo: PaseoSearchApiLike;
  wsListMock: ReturnType<typeof vi.fn>;
  agListMock: ReturnType<typeof vi.fn>;
} {
  const wsPages = options?.workspacesPages ?? [
    {
      entries: [
        {
          id: "ws-live-1",
          name: "folio-main",
          title: null,
          projectId: "prj_folio",
          projectDisplayName: "folio",
          branch: "main",
          status: "running",
          background: false,
          createdAt: "2026-12-20T08:00:00.000Z",
          updatedAt: "2026-12-22T11:30:00.000Z",
          activityAt: "2026-12-22T11:35:00.000Z",
        },
      ],
      hasMore: false,
      nextCursor: null,
    },
  ];
  const agPages = options?.agentsPages ?? [
    {
      entries: [
        {
          agent: {
            id: "ag-live-1",
            title: "实现搜索插件",
            provider: "antigravity",
            model: "gemini-4-neon",
            status: "running",
            workspaceId: "ws-live-1",
            createdAt: "2026-12-22T10:00:00.000Z",
            updatedAt: "2026-12-22T11:35:00.000Z",
            archivedAt: null,
            background: false,
            requiresAttention: false,
            attentionReason: null,
          },
          project: {
            projectKey: "prj_folio",
            projectName: "folio",
            workspaceName: "folio-main",
            checkout: { currentBranch: "main" },
          },
        },
        {
          agent: {
            id: "ag-arch-old",
            title: "旧会话",
            provider: "codex",
            model: "gpt-5",
            status: "idle",
            workspaceId: "ws-arch-derived",
            createdAt: "2026-12-18T10:00:00.000Z",
            updatedAt: "2026-12-18T12:00:00.000Z",
            archivedAt: "2026-12-18T12:05:00.000Z",
            background: false,
            requiresAttention: false,
            attentionReason: null,
          },
          project: {
            projectKey: "prj_paseo",
            projectName: "paseo",
            workspaceName: "paseo-old-search",
            checkout: { currentBranch: "spike/old-search" },
          },
        },
        {
          agent: {
            id: "ag-arch-new",
            title: "最新归档会话",
            provider: "claude",
            model: "claude-4.5-sonnet",
            status: "error",
            workspaceId: "ws-arch-derived",
            createdAt: "2026-12-19T10:00:00.000Z",
            updatedAt: "2026-12-21T15:00:00.000Z",
            archivedAt: "2026-12-21T15:10:00.000Z",
            background: false,
            requiresAttention: true,
            attentionReason: "error",
          },
          project: {
            projectKey: "prj_paseo",
            projectName: "paseo",
            workspaceName: "paseo-old-search",
            checkout: { currentBranch: "spike/old-search" },
          },
        },
      ],
      hasMore: false,
      nextCursor: null,
    },
  ];

  const wsListMock = vi.fn(async (opts?: { page?: { cursor?: string } }) => {
    if (options?.failWith) throw options.failWith;
    const cursor = opts?.page?.cursor;
    const page = cursor ? (wsPages[1] ?? wsPages[wsPages.length - 1]) : wsPages[0];
    return {
      entries: page?.entries ?? [],
      pageInfo: { hasMore: Boolean(page?.hasMore), nextCursor: page?.nextCursor ?? null },
    };
  });
  const agListMock = vi.fn(async (opts?: { page?: { cursor?: string } }) => {
    if (options?.failWith) throw options.failWith;
    const cursor = opts?.page?.cursor;
    const page = cursor ? (agPages[1] ?? agPages[agPages.length - 1]) : agPages[0];
    return {
      entries: page?.entries ?? [],
      pageInfo: { hasMore: Boolean(page?.hasMore), nextCursor: page?.nextCursor ?? null },
    };
  });

  return {
    paseo: {
      workspaces: { list: wsListMock },
      agents: { list: agListMock },
    },
    wsListMock,
    agListMock,
  };
}

describe("SearchIndexService", () => {
  let tmpDir: string;
  let archiveStore: ArchivedWorkspaceStore;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-search-idx-"));
    archiveStore = new ArchivedWorkspaceStore(() => tmpDir);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("synthesizes archived workspaces from archived agents and merges hook-recorded empty workspaces", async () => {
    await archiveStore.recordArchivedWorkspace({
      id: "ws-hook-empty",
      name: "empty-archived-ws",
      projectId: "prj_demo",
      projectName: "demo",
      cwd: "/tmp/empty-archived-ws",
      branch: "feat/empty",
      archivedAt: "2026-12-22T09:00:00.000Z",
    });

    const { paseo } = createMockPaseo();
    const service = new SearchIndexService({
      archiveStore,
      now: () => Date.parse("2026-12-22T12:00:00.000Z"),
    });

    const res = await service.query(paseo, {
      query: "type:workspace state:archived",
      sort: "updated_desc",
      offset: 0,
      limit: 50,
    });

    expect(res.totalMatches).toBe(2);
    const derived = res.items.find((i) => i.id === "ws-arch-derived");
    const hookEmpty = res.items.find((i) => i.id === "ws-hook-empty");

    expect(derived).toMatchObject({
      entityType: "workspace",
      lifecycle: "archived",
      title: "paseo-old-search",
      projectName: "paseo",
      branch: "spike/old-search",
      agentCount: 2,
      latestAgentId: "ag-arch-new",
      latestAgentTitle: "最新归档会话",
      archiveSource: "agent_derived",
    });

    expect(hookEmpty).toMatchObject({
      entityType: "workspace",
      lifecycle: "archived",
      title: "empty-archived-ws",
      projectName: "demo",
      branch: "feat/empty",
      agentCount: 0,
      latestAgentId: null,
      archiveSource: "hook_recorded",
    });
  });

  it("deduplicates concurrent builds (single-flight) and rebuilds after markDirty()", async () => {
    const { paseo, agListMock } = createMockPaseo();
    let clock = Date.parse("2026-12-22T12:00:00.000Z");
    const service = new SearchIndexService({
      archiveStore,
      ttlMs: 30_000,
      now: () => clock,
    });

    await Promise.all([
      service.query(paseo, { query: "", sort: "updated_desc", offset: 0, limit: 50 }),
      service.query(paseo, { query: "type:agent", sort: "updated_desc", offset: 0, limit: 50 }),
    ]);
    expect(agListMock).toHaveBeenCalledTimes(1);

    // Within TTL: uses cache
    clock += 5_000;
    await service.query(paseo, { query: "", sort: "updated_desc", offset: 0, limit: 50 });
    expect(agListMock).toHaveBeenCalledTimes(1);

    // After markDirty: rebuilds
    service.markDirty();
    await service.query(paseo, { query: "", sort: "updated_desc", offset: 0, limit: 50 });
    expect(agListMock).toHaveBeenCalledTimes(2);
  });

  it("propagates daemon errors instead of silently returning stale results", async () => {
    const { paseo } = createMockPaseo({ failWith: new Error("daemon offline") });
    const service = new SearchIndexService({ archiveStore });
    await expect(
      service.query(paseo, { query: "", sort: "updated_desc", offset: 0, limit: 50 }),
    ).rejects.toThrow(/daemon offline/);
  });

  it("does not lose markDirty() invalidations that arrive while a build is in flight", async () => {
    let signalBuildEntered!: () => void;
    const buildEntered = new Promise<void>((resolve) => {
      signalBuildEntered = resolve;
    });
    let releaseFirstBuild!: () => void;
    let callCount = 0;
    const paseo: PaseoSearchApiLike = {
      workspaces: {
        list: vi.fn(async () => {
          callCount += 1;
          if (callCount === 1) {
            signalBuildEntered();
            await new Promise<void>((resolve) => {
              releaseFirstBuild = resolve;
            });
          }
          return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
        }),
      },
      agents: {
        list: vi.fn(async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } })),
      },
    };

    const service = new SearchIndexService({ archiveStore, ttlMs: 60_000 });
    const firstQuery = service.query(paseo, {
      query: "",
      sort: "updated_desc",
      offset: 0,
      limit: 50,
    });
    await buildEntered;
    service.markDirty();
    releaseFirstBuild();
    await firstQuery;

    // Next query must rebuild because markDirty() happened after build 1 started
    await service.query(paseo, { query: "", sort: "updated_desc", offset: 0, limit: 50 });
    expect(callCount).toBe(2);
  });

  it("paginates workspaces and agents with cursor forwarding, deduplication, and cycle guard", async () => {
    const { paseo, wsListMock, agListMock } = createMockPaseo({
      workspacesPages: [
        {
          entries: [{ id: "ws-p1", name: "ws-one", projectId: "p1", projectDisplayName: "proj", status: "done" }],
          hasMore: true,
          nextCursor: "cur-ws-2",
        },
        {
          entries: [
            { id: "ws-p1", name: "ws-one-dup", projectId: "p1", projectDisplayName: "proj", status: "done" },
            { id: "ws-p2", name: "ws-two", projectId: "p1", projectDisplayName: "proj", status: "running" },
          ],
          hasMore: true,
          nextCursor: "cur-ws-2", // duplicate cursor must terminate loop
        },
      ],
      agentsPages: [
        {
          entries: [
            {
              agent: { id: "ag-p1", title: "Page 1", provider: "codex", status: "idle", workspaceId: "ws-p1", updatedAt: "2026-12-22T10:00:00.000Z" },
              project: null,
            },
          ],
          hasMore: true,
          nextCursor: "cur-ag-2",
        },
        {
          entries: [
            {
              agent: { id: "ag-p2", title: "Page 2", provider: "codex", status: "idle", workspaceId: "ws-p2", updatedAt: "2026-12-22T11:00:00.000Z" },
              project: null,
            },
          ],
          hasMore: false,
          nextCursor: null,
        },
      ],
    });

    let clock = Date.parse("2026-12-22T12:00:00.000Z");
    const service = new SearchIndexService({
      archiveStore,
      ttlMs: 30_000,
      softDirtyCooldownMs: 3_000,
      now: () => clock,
    });

    const res = await service.query(paseo, { query: "", sort: "updated_desc", offset: 0, limit: 50 });
    expect(res.totalMatches).toBe(4);
    expect(wsListMock).toHaveBeenCalledTimes(2);
    expect(wsListMock).toHaveBeenNthCalledWith(1, {
      includeBackground: true,
      filter: { includeBackground: true },
      page: { limit: 200 },
    });
    expect(wsListMock).toHaveBeenNthCalledWith(2, {
      includeBackground: true,
      filter: { includeBackground: true },
      page: { limit: 200, cursor: "cur-ws-2" },
    });
    expect(agListMock).toHaveBeenNthCalledWith(1, {
      includeBackground: true,
      filter: { includeArchived: true, includeBackground: true },
      page: { limit: 200 },
    });

    // Soft dirty within cooldown does not thrash
    service.markSoftDirty();
    clock += 1_000;
    await service.query(paseo, { query: "", sort: "updated_desc", offset: 0, limit: 50 });
    expect(agListMock).toHaveBeenCalledTimes(2);

    // After cooldown expires, soft dirty triggers rebuild
    clock += 3_000;
    await service.query(paseo, { query: "", sort: "updated_desc", offset: 0, limit: 50 });
    expect(agListMock).toHaveBeenCalledTimes(4);

    // Explicit refresh forces rebuild immediately
    await service.refresh(paseo);
    expect(agListMock).toHaveBeenCalledTimes(6);
  });

  it("uses newer of archivedAt and agent updatedAt for archived workspaces so recently archived old workspaces match updated:7d", async () => {
    await archiveStore.recordArchivedWorkspace({
      id: "ws-old-agent-recent-archive",
      name: "old-work-archived-today",
      projectId: "prj_1",
      projectName: "folio",
      cwd: "/tmp/old-work",
      branch: "feat/old",
      archivedAt: "2026-12-22T11:00:00.000Z",
    });

    const { paseo } = createMockPaseo({
      workspacesPages: [{ entries: [], hasMore: false, nextCursor: null }],
      agentsPages: [
        {
          entries: [
            {
              agent: {
                id: "ag-very-old",
                title: "一个月前的会话",
                provider: "codex",
                model: "gpt-5",
                status: "idle",
                workspaceId: "ws-old-agent-recent-archive",
                createdAt: "2026-11-01T10:00:00.000Z",
                updatedAt: "2026-11-02T10:00:00.000Z",
                archivedAt: "2026-12-22T11:00:00.000Z",
                background: false,
                requiresAttention: false,
                attentionReason: null,
              },
              project: {
                projectKey: "prj_1",
                projectName: "folio",
                workspaceName: "old-work-archived-today",
                checkout: { currentBranch: "feat/old" },
              },
            },
          ],
          hasMore: false,
          nextCursor: null,
        },
      ],
    });

    const service = new SearchIndexService({
      archiveStore,
      now: () => Date.parse("2026-12-22T12:00:00.000Z"),
    });
    const res = await service.query(paseo, {
      query: "type:workspace state:archived updated:7d",
      sort: "updated_desc",
      offset: 0,
      limit: 50,
    });
    expect(res.items).toHaveLength(1);
    expect(res.items[0]?.id).toBe("ws-old-agent-recent-archive");
    expect(res.items[0]?.updatedAt).toBe("2026-12-22T11:00:00.000Z");
  });
});
