import { describe, expect, it } from "vitest";
import { PARENT_AGENT_ID_LABEL } from "../shared/contract.js";
import {
  buildAgentForest,
  buildSubagentSubtree,
  classifyAgentBucket,
  formatContextUsage,
  formatDurationCompact,
  formatExecutiveBriefMarkdown,
  formatTokenCount,
  normalizeTokenUsage,
  triageFleet,
  type RawAgentInput,
  type RawWorkspaceInput,
} from "../shared/triage.js";

const NOW = Date.parse("2026-12-22T02:00:00.000Z");

function isoMinusMinutes(mins: number): string {
  return new Date(NOW - mins * 60_000).toISOString();
}

describe("Attention Triage Engine (shared/triage.ts)", () => {
  it("sorts all five triage buckets strictly by priority order", () => {
    const agents: RawAgentInput[] = [
      {
        id: "ag_idle",
        title: "Idle Helper",
        status: "idle",
        updatedAt: isoMinusMinutes(1),
      },
      {
        id: "ag_running",
        title: "Active Coder",
        status: "running",
        model: "claude-sonnet-4",
        updatedAt: isoMinusMinutes(2),
        activeTurn: { turnId: "t1", startedAt: isoMinusMinutes(3) },
      },
      {
        id: "ag_error",
        title: "Broken Build",
        status: "error",
        lastError: "Exit code 1",
        updatedAt: isoMinusMinutes(5),
      },
      {
        id: "ag_review",
        title: "Finished PR",
        status: "idle",
        requiresAttention: true,
        attentionReason: "finished",
        attentionTimestamp: isoMinusMinutes(4),
      },
      {
        id: "ag_perm",
        title: "Needs Shell Approval",
        status: "running",
        pendingPermissions: [{ id: "p1", title: "Run npm test", toolName: "bash" }],
        updatedAt: isoMinusMinutes(6),
      },
    ];

    const snap = triageFleet(agents, [], { nowMs: NOW });
    expect(snap.agents.map((a) => a.id)).toEqual([
      "ag_perm",
      "ag_review",
      "ag_error",
      "ag_running",
      "ag_idle",
    ]);
    expect(snap.agents.map((a) => a.bucket)).toEqual([
      "needs_permission",
      "needs_review",
      "errored",
      "running",
      "idle",
    ]);
    expect(snap.counts).toEqual({
      needs_permission: 1,
      needs_review: 1,
      errored: 1,
      running: 1,
      idle: 1,
    });
    expect(snap.attentionTotal).toBe(3);
    expect(snap.activeTotal).toBe(4);
  });

  it("escalates stalled running agents past threshold into errored bucket", () => {
    const stalled = classifyAgentBucket(
      {
        id: "ag_stalled",
        status: "running",
        updatedAt: isoMinusMinutes(25),
        activeTurn: { turnId: "t2", startedAt: isoMinusMinutes(30) },
      },
      { nowMs: NOW, stalledThresholdMs: 15 * 60_000 },
    );
    expect(stalled.bucket).toBe("errored");
    expect(stalled.isStalled).toBe(true);
    expect(stalled.bucketReason).toContain("25 分钟");

    const healthy = classifyAgentBucket(
      {
        id: "ag_fresh",
        status: "running",
        updatedAt: isoMinusMinutes(4),
        activeTurn: { turnId: "t3", startedAt: isoMinusMinutes(10) },
      },
      { nowMs: NOW, stalledThresholdMs: 15 * 60_000 },
    );
    expect(healthy.bucket).toBe("running");
    expect(healthy.isStalled).toBe(false);
  });

  it("classifies agents waiting on background/subagent work as running", () => {
    const res = classifyAgentBucket(
      {
        id: "ag_wait",
        status: "idle",
        waitingOn: 2,
        updatedAt: isoMinusMinutes(1),
      },
      { nowMs: NOW, stalledThresholdMs: 15 * 60_000 },
    );
    expect(res.bucket).toBe("running");
    expect(res.bucketReason).toContain("2 项");
  });

  it("groups multi-level parent -> child -> grandchild trees via paseo.parent-agent-id and rolls up counts", () => {
    const workspaces: RawWorkspaceInput[] = [
      { id: "ws_1", name: "paseo-plugins", branch: "feat/cos", projectDisplayName: "Paseo" },
    ];
    const agents: RawAgentInput[] = [
      {
        id: "coord",
        title: "Coordinator",
        status: "idle",
        workspaceId: "ws_1",
        updatedAt: isoMinusMinutes(10),
      },
      {
        id: "child_a",
        title: "Worker A",
        status: "running",
        workspaceId: "ws_1",
        labels: { [PARENT_AGENT_ID_LABEL]: "coord" },
        updatedAt: isoMinusMinutes(2),
      },
      {
        id: "grandchild_1",
        title: "Reviewer Grandchild",
        status: "running",
        workspaceId: "ws_1",
        labels: { [PARENT_AGENT_ID_LABEL]: "child_a" },
        pendingPermissions: [{ id: "perm_1", title: "Write file" }],
        updatedAt: isoMinusMinutes(1),
      },
      {
        id: "child_b",
        title: "Worker B",
        status: "idle",
        requiresAttention: true,
        attentionReason: "finished",
        parentAgentId: "coord",
        updatedAt: isoMinusMinutes(3),
      },
    ];

    const snap = triageFleet(agents, workspaces, { nowMs: NOW });
    const byId = new Map(snap.agents.map((a) => [a.id, a]));

    expect(byId.get("coord")?.directChildCount).toBe(2);
    expect(byId.get("coord")?.descendantCount).toBe(3);
    expect(byId.get("coord")?.subtreeHighestBucket).toBe("needs_permission");
    expect(byId.get("coord")?.subtreeAttentionCount).toBe(2);
    expect(byId.get("coord")?.workspaceName).toBe("paseo-plugins");
    expect(byId.get("coord")?.workspaceBranch).toBe("feat/cos");

    expect(byId.get("child_a")?.depth).toBe(1);
    expect(byId.get("child_a")?.rootAgentId).toBe("coord");
    expect(byId.get("grandchild_1")?.depth).toBe(2);
    expect(byId.get("grandchild_1")?.rootAgentId).toBe("coord");

    const forest = buildAgentForest(snap.agents);
    expect(forest).toHaveLength(1);
    expect(forest[0]?.agent.id).toBe("coord");
    expect(forest[0]?.children.map((c) => c.agent.id)).toEqual(["child_a", "child_b"]);
    expect(forest[0]?.children[0]?.children.map((g) => g.agent.id)).toEqual(["grandchild_1"]);
  });

  it("breaks 2-node, 3-node, and self-referencing parent cycles safely without dropping any agent", () => {
    const agents: RawAgentInput[] = [
      // 2-node cycle: c1 <-> c2
      { id: "c2", title: "Cycle 2", status: "running", labels: { [PARENT_AGENT_ID_LABEL]: "c1" } },
      { id: "c1", title: "Cycle 1", status: "running", labels: { [PARENT_AGENT_ID_LABEL]: "c2" } },
      // 3-node cycle: t1 -> t2 -> t3 -> t1
      { id: "t1", title: "Tri 1", status: "idle", labels: { [PARENT_AGENT_ID_LABEL]: "t3" } },
      { id: "t2", title: "Tri 2", status: "idle", labels: { [PARENT_AGENT_ID_LABEL]: "t1" } },
      { id: "t3", title: "Tri 3", status: "idle", labels: { [PARENT_AGENT_ID_LABEL]: "t2" } },
      // Self cycle
      { id: "self_1", title: "Self", status: "idle", labels: { [PARENT_AGENT_ID_LABEL]: "self_1" } },
    ];

    const snap = triageFleet(agents, [], { nowMs: NOW });
    expect(snap.agents).toHaveLength(6);

    const byId = new Map(snap.agents.map((a) => [a.id, a]));
    // Deterministic cycle-break picks lexicographically smallest node in each cycle
    expect(byId.get("c1")?.cycleBroken).toBe(true);
    expect(byId.get("c1")?.resolvedParentId).toBeNull();
    expect(byId.get("c2")?.resolvedParentId).toBe("c1");

    expect(byId.get("t1")?.cycleBroken).toBe(true);
    expect(byId.get("t1")?.resolvedParentId).toBeNull();
    expect(byId.get("t2")?.resolvedParentId).toBe("t1");
    expect(byId.get("t3")?.resolvedParentId).toBe("t2");

    expect(byId.get("self_1")?.resolvedParentId).toBeNull();

    const forest = buildAgentForest(snap.agents);
    const flatten = (nodes: typeof forest): string[] =>
      nodes.flatMap((n) => [n.agent.id, ...flatten(n.children)]);
    expect(flatten(forest).sort()).toEqual(["c1", "c2", "self_1", "t1", "t2", "t3"]);

    // buildSubagentSubtree must NOT resurrect the broken cycle edge c1 -> c2
    const c2Subtree = buildSubagentSubtree(snap.agents, "c2");
    expect(c2Subtree.descendants).toHaveLength(0);
    const c1Subtree = buildSubagentSubtree(snap.agents, "c1");
    expect(c1Subtree.descendants.map((d) => d.id)).toEqual(["c2"]);
  });

  it("supports rootAgentId scoping and buildSubagentSubtree for coordinator peek", () => {
    const agents: RawAgentInput[] = [
      { id: "root_a", title: "Coord A", status: "running" },
      { id: "sub_a1", title: "Sub A1", status: "running", labels: { [PARENT_AGENT_ID_LABEL]: "root_a" } },
      {
        id: "sub_a1_g1",
        title: "Grandchild A1",
        status: "idle",
        requiresAttention: true,
        attentionReason: "finished",
        labels: { [PARENT_AGENT_ID_LABEL]: "sub_a1" },
      },
      { id: "unrelated", title: "Other Session", status: "error", lastError: "boom" },
    ];

    const scoped = triageFleet(agents, [], { nowMs: NOW, rootAgentId: "root_a" });
    expect(scoped.agents.map((a) => a.id).sort()).toEqual(["root_a", "sub_a1", "sub_a1_g1"]);

    const subtree = buildSubagentSubtree(scoped.agents, "root_a");
    expect(subtree.coordinator?.id).toBe("root_a");
    expect(subtree.descendants.map((d) => d.id)).toEqual(["sub_a1_g1", "sub_a1"]);
    expect(subtree.counts.needs_review).toBe(1);
    expect(subtree.counts.running).toBe(1);
    expect(subtree.forest).toHaveLength(1);
    expect(subtree.forest[0]?.agent.id).toBe("sub_a1");
    expect(subtree.forest[0]?.children[0]?.agent.id).toBe("sub_a1_g1");
  });

  it("filters background helpers unless includeBackground is true", () => {
    const agents: RawAgentInput[] = [
      { id: "fg", title: "Foreground", status: "running", background: false },
      { id: "bg", title: "Background", status: "running", background: true },
    ];

    expect(triageFleet(agents, [], { nowMs: NOW }).agents.map((a) => a.id)).toEqual(["fg"]);
    expect(
      triageFleet(agents, [], { nowMs: NOW, includeBackground: true }).agents.map((a) => a.id).sort(),
    ).toEqual(["bg", "fg"]);
  });

  it("normalizes token usage, context percentages, and formatting helpers accurately", () => {
    const usage = normalizeTokenUsage({
      inputTokens: 12_500,
      outputTokens: 3_500,
      contextWindowUsedTokens: 150_000,
      contextWindowMaxTokens: 200_000,
    });
    expect(usage.totalTokens).toBe(16_000);
    expect(usage.contextUsagePercent).toBe(75);
    expect(formatContextUsage(usage)).toBe("75% (150.0k/200.0k)");

    const clamped = normalizeTokenUsage({
      contextWindowUsedTokens: 300_000,
      contextWindowMaxTokens: 200_000,
    });
    expect(clamped.contextUsagePercent).toBe(100);

    expect(formatTokenCount(null)).toBe("—");
    expect(formatTokenCount(850)).toBe("850");
    expect(formatTokenCount(42_100)).toBe("42.1k");
    expect(formatTokenCount(1_250_000)).toBe("1.3M");

    expect(formatDurationCompact(45_000)).toBe("45s");
    expect(formatDurationCompact(125_000)).toBe("2m5s");
    expect(formatDurationCompact(3_660_000)).toBe("1h1m");
    expect(formatDurationCompact(90_000_000)).toBe("1d1h");
  });

  it("generates structured Markdown war-room executive briefs with sections, delegation trees, and peek notes", () => {
    const agents: RawAgentInput[] = [
      {
        id: "coord_1",
        title: "Release Manager",
        status: "running",
        model: "gpt-5",
        workspaceId: "ws_main",
        lastUsage: { contextWindowUsedTokens: 80_000, contextWindowMaxTokens: 200_000 },
        updatedAt: isoMinusMinutes(2),
      },
      {
        id: "child_perm",
        title: "Deploy Worker",
        status: "running",
        model: "claude-opus-4",
        labels: { [PARENT_AGENT_ID_LABEL]: "coord_1" },
        pendingPermissions: [{ id: "p1", title: "Run deploy script" }],
        updatedAt: isoMinusMinutes(1),
      },
      {
        id: "idle_1",
        title: "Quiet Scratchpad",
        status: "idle",
        updatedAt: isoMinusMinutes(60),
      },
    ];
    const snap = triageFleet(agents, [{ id: "ws_main", name: "core", branch: "main" }], {
      nowMs: NOW,
    });

    const md = formatExecutiveBriefMarkdown(snap, {
      scopeLabel: "全局舰队",
      peekSummaries: { child_perm: "准备执行部署前烟雾测试" },
    });

    expect(md).toContain("# 幕僚长全局简报 · 全局舰队");
    expect(md).toContain("## 🚨 待批权限 (Needs Permission) (1)");
    expect(md).toContain("## ⚡ 执行中 (Active Running) (1)");
    expect(md).toContain("## 🌲 活跃委派树 (1)");
    expect(md).toContain("准备执行部署前烟雾测试");
    expect(md).toContain("另有 1 个空闲/归档会话已默认折叠");
    expect(md).not.toContain("Quiet Scratchpad");

    const attentionOnlyMd = formatExecutiveBriefMarkdown(snap, { attentionOnly: true });
    expect(attentionOnlyMd).toContain("Deploy Worker");
    expect(attentionOnlyMd).not.toContain("## ⚡ 执行中");
  });

  it("sorts agents within the same bucket by latest timestamp descending and tie-breaks by id", () => {
    const agents: RawAgentInput[] = [
      { id: "b_agent", title: "B", status: "running", updatedAt: isoMinusMinutes(5) },
      { id: "a_agent", title: "A", status: "running", updatedAt: isoMinusMinutes(5) },
      { id: "c_agent", title: "C", status: "running", updatedAt: isoMinusMinutes(1) },
    ];
    const snap = triageFleet(agents, [], { nowMs: NOW });
    expect(snap.agents.map((a) => a.id)).toEqual(["c_agent", "a_agent", "b_agent"]);
  });
});
