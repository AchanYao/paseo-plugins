import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];
import { describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import {
  buildChiefOfStaffTools,
  shouldAttachChiefOfStaffTools,
  toolsAndPromptForSession,
} from "../server/agent-tools.js";
import {
  extractLatestTurnSummary,
  fetchFleetSnapshot,
  generateExecutiveBrief,
  peekAgentLatestTurn,
  searchBriefAttachments,
} from "../server/briefing.js";
import {
  PARENT_AGENT_ID_LABEL,
  cosAgentPeekRpc,
  cosBriefGenerateRpc,
  cosFleetSnapshotRpc,
  cosSearchAttachmentsRpc,
} from "../shared/contract.js";

const NOW = Date.parse("2026-12-22T02:00:00.000Z");

function createFakePaseo(overrides?: {
  agentPages?: Array<{ entries: Array<{ agent: Record<string, unknown> }>; hasMore?: boolean; nextCursor?: string | null }>;
  workspaces?: Array<Record<string, unknown>>;
  workspacesThrow?: boolean;
  timelineByAgent?: Record<string, { agent: Record<string, unknown> | null; entries: Array<Record<string, unknown>>; error?: string | null }>;
  refreshByAgent?: Record<string, { agent: Record<string, unknown> } | null>;
}): PaseoApi {
  const agentPages = overrides?.agentPages ?? [{ entries: [] }];
  const workspaces = overrides?.workspaces ?? [];
  let pageCall = 0;

  return {
    agents: {
      list: vi.fn(async () => {
        const page = agentPages[Math.min(pageCall, agentPages.length - 1)]!;
        pageCall += 1;
        return {
          requestId: `req_${pageCall}`,
          entries: page.entries,
          pageInfo: {
            hasMore: Boolean(page.hasMore),
            nextCursor: page.nextCursor ?? null,
            prevCursor: null,
          },
        };
      }),
      ref: vi.fn((agentId: string) => ({
        timeline: {
          refetch: vi.fn(async () => {
            const found = overrides?.timelineByAgent?.[agentId];
            if (!found) {
              return { agent: null, entries: [], error: null };
            }
            return {
              agent: found.agent,
              entries: found.entries,
              error: found.error ?? null,
            };
          }),
        },
        refresh: vi.fn(async () => overrides?.refreshByAgent?.[agentId] ?? null),
      })),
    },
    workspaces: {
      list: vi.fn(async () => {
        if (overrides?.workspacesThrow) throw new Error("workspace rpc unavailable");
        return {
          requestId: "ws_req_1",
          entries: workspaces,
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        };
      }),
    },
  } as unknown as PaseoApi;
}

describe("Server Briefing Engine & Agent Tool", () => {
  it("paginates agents and joins workspace metadata cleanly, surviving workspace list errors", async () => {
    const paseo = createFakePaseo({
      agentPages: [
        {
          entries: [
            {
              agent: {
                id: "ag_1",
                title: "Lead",
                provider: "codex",
                model: "gpt-5",
                status: "running",
                workspaceId: "ws_1",
                updatedAt: new Date(NOW - 30_000).toISOString(),
                labels: {},
                pendingPermissions: [],
              },
            },
          ],
          hasMore: true,
          nextCursor: "cur_2",
        },
        {
          entries: [
            {
              agent: {
                id: "ag_2",
                title: "Child",
                provider: "claude",
                model: "claude-sonnet-4",
                status: "idle",
                requiresAttention: true,
                attentionReason: "finished",
                workspaceId: "ws_1",
                updatedAt: new Date(NOW - 10_000).toISOString(),
                labels: { [PARENT_AGENT_ID_LABEL]: "ag_1" },
                pendingPermissions: [],
              },
            },
          ],
          hasMore: false,
          nextCursor: null,
        },
      ],
      workspaces: [{ id: "ws_1", name: "chief-of-staff", branch: "feat/cos", projectDisplayName: "Plugins" }],
    });

    const snap = await fetchFleetSnapshot(paseo, { nowMs: NOW });
    expect(snap.totalAgents).toBe(2);
    expect(snap.agents[0]?.id).toBe("ag_2");
    expect(snap.agents[0]?.bucket).toBe("needs_review");
    expect(snap.agents[0]?.workspaceName).toBe("chief-of-staff");
    expect(snap.agents[1]?.directChildCount).toBe(1);

    const resilientPaseo = createFakePaseo({
      agentPages: [
        {
          entries: [{ agent: { id: "ag_only", title: "Solo", status: "running", labels: {}, pendingPermissions: [] } }],
        },
      ],
      workspacesThrow: true,
    });
    const resilientSnap = await fetchFleetSnapshot(resilientPaseo, { nowMs: NOW });
    expect(resilientSnap.totalAgents).toBe(1);
    expect(resilientSnap.agents[0]?.workspaceName).toBeNull();
  });

  it("extracts latest turn summary respecting assistant > newer error > tool_call > reasoning > user priority", () => {
    expect(
      extractLatestTurnSummary([
        { timestamp: "2026-12-22T01:00:00.000Z", item: { type: "user_message", text: "Fix bug" } },
        { timestamp: "2026-12-22T01:00:10.000Z", item: { type: "tool_call", name: "run_tests", status: "done" } },
        { timestamp: "2026-12-22T01:00:20.000Z", item: { type: "assistant_message", text: "Fixed all 12 tests." } },
      ]),
    ).toMatchObject({
      kind: "assistant_message",
      summary: "Fixed all 12 tests.",
      toolName: "run_tests",
    });

    expect(
      extractLatestTurnSummary([
        { timestamp: "2026-12-22T01:00:10.000Z", item: { type: "assistant_message", text: "Starting build" } },
        { timestamp: "2026-12-22T01:00:30.000Z", item: { type: "error", message: "OOM killed" } },
      ]),
    ).toMatchObject({
      kind: "error",
      summary: "报错：OOM killed",
    });

    expect(
      extractLatestTurnSummary([
        { timestamp: "2026-12-22T01:00:10.000Z", item: { type: "tool_call", name: "edit_file", status: "running" } },
      ]),
    ).toMatchObject({
      kind: "tool_call",
      toolName: "edit_file",
    });

    // Multi-turn: Turn 2 active tool call must NOT be masked by Turn 1 assistant reply
    expect(
      extractLatestTurnSummary([
        { turnId: "t1", timestamp: "2026-12-22T01:00:00.000Z", item: { type: "assistant_message", text: "Old Turn 1 reply" } },
        { turnId: "t2", timestamp: "2026-12-22T01:05:00.000Z", item: { type: "user_message", text: "Now run build" } },
        {
          turnId: "t2",
          timestamp: "2026-12-22T01:05:02.000Z",
          item: { type: "tool_call", name: "bash", status: "running", detail: { command: "npm run build" } },
        },
      ]),
    ).toMatchObject({
      kind: "tool_call",
      toolName: "bash",
      summary: "调用工具 bash (running)：npm run build",
    });

    // Missing-timestamp error after assistant message still wins via chronological index
    expect(
      extractLatestTurnSummary([
        { turnId: "t3", timestamp: "2026-12-22T01:00:00.000Z", item: { type: "assistant_message", text: "Working..." } },
        { turnId: "t3", item: { type: "error", message: "Stream aborted" } },
      ]),
    ).toMatchObject({
      kind: "error",
      summary: "报错：Stream aborted",
    });

    // Structured object error on tool_call extracts error.message
    expect(
      extractLatestTurnSummary([
        {
          turnId: "t4",
          item: { type: "tool_call", name: "read_file", error: { message: "ENOENT" } },
        },
      ]),
    ).toMatchObject({
      kind: "tool_call",
      summary: "read_file 失败：ENOENT",
    });

    expect(extractLatestTurnSummary([])).toMatchObject({ kind: "none" });
  });

  it("peeks agent latest turn with token usage and gracefully falls back when agent is missing", async () => {
    const paseo = createFakePaseo({
      timelineByAgent: {
        ag_child: {
          agent: {
            id: "ag_child",
            title: "Subagent Worker",
            provider: "claude",
            model: "claude-sonnet-4",
            status: "running",
            updatedAt: new Date(NOW - 45_000).toISOString(),
            lastUsage: {
              inputTokens: 10_000,
              outputTokens: 2_500,
              contextWindowUsedTokens: 50_000,
              contextWindowMaxTokens: 200_000,
            },
            pendingPermissions: [],
            labels: {},
          },
          entries: [
            {
              timestamp: "2026-12-22T01:59:30.000Z",
              item: { type: "assistant_message", text: "Completed typecheck and moving to unit tests." },
            },
          ],
        },
      },
    });

    const peeked = await peekAgentLatestTurn(paseo, { agentId: "ag_child", nowMs: NOW });
    expect(peeked.found).toBe(true);
    expect(peeked.latestActivityKind).toBe("assistant_message");
    expect(peeked.latestTurnSummary).toContain("Completed typecheck");
    expect(peeked.tokenUsage.contextUsagePercent).toBe(25);
    expect(peeked.tokenUsage.totalTokens).toBe(12_500);

    const missing = await peekAgentLatestTurn(paseo, { agentId: "ag_missing", nowMs: NOW });
    expect(missing.found).toBe(false);
    expect(missing.bucket).toBe("idle");
  });

  it("generates executive briefs with optional includePeek enrichment and builds attachment search results", async () => {
    const paseo = createFakePaseo({
      agentPages: [
        {
          entries: [
            {
              agent: {
                id: "ag_urgent",
                title: "DB Migration",
                provider: "codex",
                model: "gpt-5",
                status: "running",
                workspaceId: "ws_api",
                pendingPermissions: [{ id: "p1", title: "Apply SQL" }],
                updatedAt: new Date(NOW - 20_000).toISOString(),
                labels: {},
              },
            },
          ],
        },
      ],
      workspaces: [{ id: "ws_api", name: "backend-api", branch: "main" }],
      timelineByAgent: {
        ag_urgent: {
          agent: {
            id: "ag_urgent",
            title: "DB Migration",
            status: "running",
            pendingPermissions: [{ id: "p1", title: "Apply SQL" }],
            labels: {},
          },
          entries: [
            {
              timestamp: "2026-12-22T01:59:40.000Z",
              item: { type: "assistant_message", text: "Waiting for approval to run migration 042." },
            },
          ],
        },
      },
    });

    const brief = await generateExecutiveBrief(paseo, { includePeek: true, nowMs: NOW });
    expect(brief.attentionTotal).toBe(1);
    expect(brief.markdown).toContain("Waiting for approval to run migration 042.");

    const attachments = await searchBriefAttachments(paseo, "backend", { nowMs: NOW });
    expect(attachments.some((i) => i.title.includes("backend-api"))).toBe(true);
    const allAttachments = await searchBriefAttachments(paseo, "", { nowMs: NOW });
    expect(allAttachments.map((a) => a.id)).toContain("brief-all");
    expect(allAttachments.map((a) => a.id)).toContain("brief-attention");
  });

  it("enforces agent tool attachment guards for interactive, background, Folio stage, and disabledTools sessions", async () => {
    expect(
      shouldAttachChiefOfStaffTools({ purpose: "interactive", background: false, labels: {} }),
    ).toBe(true);
    expect(
      shouldAttachChiefOfStaffTools({ purpose: "history", background: false, labels: {} }),
    ).toBe(false);
    expect(
      shouldAttachChiefOfStaffTools({ purpose: "interactive", background: true, labels: {} }),
    ).toBe(false);
    expect(
      shouldAttachChiefOfStaffTools({
        purpose: "interactive",
        background: false,
        labels: { "folio.task_id": "tsk_123" },
      }),
    ).toBe(false);

    const tools = buildChiefOfStaffTools({
      readConfig: async () => ({ stalledThresholdMinutes: 15, includeBackground: false }),
    });

    const blocked = await toolsAndPromptForSession({
      request: {
        purpose: "interactive",
        background: false,
        labels: {},
        capabilities: { tools: true, disabledTools: ["cos_fleet_brief"], appendSystemPrompt: true },
      },
      readEnabled: async () => true,
      tools,
    });
    expect(blocked).toBeNull();
  });

  it("executes cos_fleet_brief agent tool for all, descendants, and workspace scopes", async () => {
    const paseo = createFakePaseo({
      agentPages: [
        {
          entries: [
            { agent: { id: "coord_me", title: "Me", status: "running", workspaceId: "ws_1", labels: {}, pendingPermissions: [] } },
            {
              agent: {
                id: "child_1",
                title: "My Child",
                status: "idle",
                requiresAttention: true,
                attentionReason: "finished",
                workspaceId: "ws_1",
                labels: { [PARENT_AGENT_ID_LABEL]: "coord_me" },
                pendingPermissions: [],
              },
            },
            {
              agent: {
                id: "other_ws",
                title: "Other WS Agent",
                status: "error",
                lastError: "crash",
                workspaceId: "ws_2",
                labels: {},
                pendingPermissions: [],
              },
            },
          ],
        },
      ],
    });

    const [tool] = buildChiefOfStaffTools({
      readConfig: async () => ({ stalledThresholdMinutes: 15, includeBackground: false }),
    });
    const ctx = {
      agent: {
        id: "coord_me",
        workspaceId: "ws_1",
        parentAgentId: null,
        provider: "codex",
        cwd: "/tmp/work",
        title: "Me",
        background: false,
        metadata: {},
      },
      paseo,
      notifications: { send: vi.fn() },
      signal: new AbortController().signal,
    };

    const descResult = await tool!.execute({ scope: "descendants" }, ctx as never);
    expect(descResult.isError).toBeUndefined();
    expect(descResult.text).toContain("My Child");
    expect(descResult.text).not.toContain("Other WS Agent");
    const structured = descResult.structuredContent as { totalAgents: number; counts: { needs_review: number } };
    expect(structured.totalAgents).toBe(2);
    expect(structured.counts.needs_review).toBe(1);

    const wsResult = await tool!.execute({ scope: "workspace" }, ctx as never);
    expect(wsResult.isError).toBeUndefined();
    expect(wsResult.text).toContain("My Child");
    expect(wsResult.text).not.toContain("Other WS Agent");

    const allResult = await tool!.execute({ scope: "all" }, ctx as never);
    expect(allResult.isError).toBeUndefined();
    expect(allResult.text).toContain("Other WS Agent");

    const nullWsResult = await tool!.execute(
      { scope: "workspace" },
      { ...ctx, agent: { ...ctx.agent, workspaceId: null } } as never,
    );
    expect(nullWsResult.text).toContain("未绑定工作区");
  });

  it("returns isError from cos_fleet_brief when Paseo SDK throws", async () => {
    const brokenPaseo = {
      agents: { list: vi.fn(async () => { throw new Error("daemon offline"); }) },
      workspaces: { list: vi.fn(async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } })) },
    } as unknown as PaseoApi;

    const [tool] = buildChiefOfStaffTools({
      readConfig: async () => ({ stalledThresholdMinutes: 15, includeBackground: false }),
    });
    const res = await tool!.execute(
      { scope: "all" },
      {
        agent: {
          id: "coord_me",
          workspaceId: "ws_1",
          parentAgentId: null,
          provider: "codex",
          cwd: "/tmp/work",
          title: "Me",
          background: false,
          metadata: {},
        },
        paseo: brokenPaseo,
        notifications: { send: vi.fn() },
        signal: new AbortController().signal,
      } as never,
    );
    expect(res.isError).toBe(true);
    expect(res.text).toContain("daemon offline");
  });

  it("wires index.server.ts RPCs and fails closed when settings are invalid or disabled", async () => {
    let settingsState: { status: "ready"; values: { enableAgentTools: boolean; stalledThresholdMinutes: number; includeBackground: boolean }; revision: string } | { status: "invalid"; error: string; revision: string } = {
      status: "ready",
      values: { enableAgentTools: true, stalledThresholdMinutes: 15, includeBackground: false },
      revision: "1",
    };

    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    let openHook: ((payload: { request: Record<string, unknown> }, ctx?: { signal?: AbortSignal }) => Promise<Record<string, unknown> | undefined>) | null = null;

    const fakeServer = {
      registerSettings: () => ({ read: async () => settingsState }),
      handle: (contract: { name: string }, fn: (...args: unknown[]) => Promise<unknown>) => {
        handlers.set(contract.name, fn);
      },
      addHook: (name: string, fn: (...args: unknown[]) => Promise<unknown>) => {
        if (name === "agent.open.before") openHook = fn as typeof openHook;
        return () => {
          openHook = null;
        };
      },
    } as unknown as PluginServerContext;

    const cleanup = contribute(fakeServer);
    expect(handlers.has(cosFleetSnapshotRpc.name)).toBe(true);
    expect(handlers.has(cosAgentPeekRpc.name)).toBe(true);
    expect(handlers.has(cosBriefGenerateRpc.name)).toBe(true);
    expect(handlers.has(cosSearchAttachmentsRpc.name)).toBe(true);
    expect(openHook).not.toBeNull();

    const opened = await openHook!({
      request: { purpose: "interactive", background: false, labels: {}, tools: [], appendSystemPrompt: [] },
    });
    expect((opened?.tools as Array<{ name: string }>).map((t) => t.name)).toEqual(["cos_fleet_brief"]);

    // Invalid settings must fail closed
    settingsState = { status: "invalid", error: "corrupt json", revision: "2" };
    const openedInvalid = await openHook!({
      request: { purpose: "interactive", background: false, labels: {}, tools: [], appendSystemPrompt: [] },
    });
    expect(openedInvalid).toBeUndefined();

    const paseo = createFakePaseo({ agentPages: [{ entries: [] }] });
    const snap = (await handlers.get(cosFleetSnapshotRpc.name)!({}, { paseo })) as { totalAgents: number };
    expect(snap.totalAgents).toBe(0);

    cleanup();
    expect(openHook).toBeNull();
  });
});
