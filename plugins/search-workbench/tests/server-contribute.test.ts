import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contributeServer from "../index.server.js";
import {
  searchQueryRpc,
  searchRefreshRpc,
  searchViewsDeleteRpc,
  searchViewsListRpc,
  searchViewsSaveRpc,
} from "../shared/contract.js";

describe("index.server contribute", () => {
  let tmpHome: string;
  const prevPaseoHome = process.env.PASEO_HOME;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-home-srv-"));
    process.env.PASEO_HOME = tmpHome;
  });

  afterEach(async () => {
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it("registers all search RPCs and lifecycle hooks, and records archived workspaces", async () => {
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
    const unsubs: ReturnType<typeof vi.fn>[] = [];

    const mockServer = {
      handle: vi.fn((contract: { name: string }, handler: (i: unknown, c: unknown) => Promise<unknown>) => {
        handlers.set(contract.name, handler);
      }),
      addHook: vi.fn((name: string, handler: (p: unknown, c: unknown) => Promise<unknown>) => {
        hooks.set(name, handler);
        const off = vi.fn();
        unsubs.push(off);
        return off;
      }),
    } as unknown as PluginServerContext;

    const cleanup = contributeServer(mockServer);

    expect(handlers.has(searchQueryRpc.name)).toBe(true);
    expect(handlers.has(searchRefreshRpc.name)).toBe(true);
    expect(handlers.has(searchViewsListRpc.name)).toBe(true);
    expect(handlers.has(searchViewsSaveRpc.name)).toBe(true);
    expect(handlers.has(searchViewsDeleteRpc.name)).toBe(true);

    expect(hooks.has("workspace.archive.after")).toBe(true);
    expect(hooks.has("workspace.create.after")).toBe(true);
    expect(hooks.has("agent.archive.after")).toBe(true);
    expect(hooks.has("agent.create.after")).toBe(true);
    expect(hooks.has("agent.turn.before")).toBe(true);
    expect(hooks.has("agent.turn.after")).toBe(true);
    expect(hooks.has("agent.permission.before")).toBe(true);
    expect(hooks.has("agent.permission.after")).toBe(true);
    expect(hooks.has("agent.close.after")).toBe(true);

    const liveWorkspaces = [
      {
        id: "ws-archived-empty",
        name: "archived-empty-branch",
        projectId: "prj_demo",
        projectDisplayName: "demo-proj",
        branch: "feat/demo-branch",
        status: "done",
      },
    ];
    let archivedFlag = false;
    const mockPaseo = {
      workspaces: {
        list: vi.fn(async () => ({
          entries: archivedFlag ? [] : liveWorkspaces,
          pageInfo: { hasMore: false, nextCursor: null },
        })),
      },
      agents: {
        list: vi.fn(async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } })),
      },
    };

    const queryHandler = handlers.get(searchQueryRpc.name)!;
    // Warm cache so lookupCachedWorkspace knows projectName & branch
    await queryHandler(
      { query: "", sort: "updated_desc", offset: 0, limit: 50 },
      { paseo: mockPaseo },
    );

    // Simulate workspace.archive.after hook enriching archived workspace from cache
    archivedFlag = true;
    const onWsArchive = hooks.get("workspace.archive.after")!;
    await onWsArchive(
      {
        workspace: {
          id: "ws-archived-empty",
          projectId: "prj_demo",
          cwd: "/tmp/ws-archived-empty",
          name: "archived-empty-branch",
          archivedAt: "2026-12-22T12:00:00.000Z",
          untrusted: false,
          metadata: {},
        },
      },
      { paseo: mockPaseo, signal: new AbortController().signal },
    );

    const queryResult = (await queryHandler(
      { query: "type:workspace state:archived", sort: "updated_desc", offset: 0, limit: 50 },
      { paseo: mockPaseo },
    )) as { items: Array<{ id: string; title: string; projectName: string | null; branch: string | null }> };

    expect(queryResult.items).toHaveLength(1);
    expect(queryResult.items[0]?.id).toBe("ws-archived-empty");
    expect(queryResult.items[0]?.title).toBe("archived-empty-branch");
    expect(queryResult.items[0]?.projectName).toBe("demo-proj");
    expect(queryResult.items[0]?.branch).toBe("feat/demo-branch");

    // Views CRUD via RPC
    const saveView = handlers.get(searchViewsSaveRpc.name)!;
    const listViews = handlers.get(searchViewsListRpc.name)!;
    const deleteView = handlers.get(searchViewsDeleteRpc.name)!;

    const saved = (await saveView(
      { name: "仅归档", query: "state:archived", sort: "updated_desc" },
      { paseo: mockPaseo },
    )) as { view: { id: string; name: string } };
    expect(saved.view.name).toBe("仅归档");

    const listed = (await listViews({}, { paseo: mockPaseo })) as { views: unknown[] };
    expect(listed.views).toHaveLength(1);

    await deleteView({ id: saved.view.id }, { paseo: mockPaseo });
    const listedAfter = (await listViews({}, { paseo: mockPaseo })) as { views: unknown[] };
    expect(listedAfter.views).toHaveLength(0);

    await cleanup();
    for (const off of unsubs) {
      expect(off).toHaveBeenCalledTimes(1);
    }
  });
});
