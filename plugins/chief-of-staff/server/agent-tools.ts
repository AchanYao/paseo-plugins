import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import { DEFAULT_STALLED_THRESHOLD_MINUTES } from "../shared/contract.js";
import { generateExecutiveBrief } from "./briefing.js";

export const FOLIO_STAGE_LABELS = [
  "folio.task_id",
  "folio.run_id",
  "folio.stage_id",
  "folio.spawn_nonce",
] as const;

export const CHIEF_OF_STAFF_SYSTEM_PROMPT =
  "你拥有只读舰队状态查询工具 cos_fleet_brief，可用于按优先级（待批权限 / 刚完工待审 / 报错阻塞 / 执行中 / 空闲）查看全局会话、当前工作区或本会话委派的子代理/孙代理树状态及最新进展。仅在需要掌握多 Agent 进展或汇报全局态势时调用。";

export type SessionOpenLike = {
  purpose: string;
  background: boolean;
  labels: Readonly<Record<string, string>>;
  capabilities?: {
    tools?: boolean;
    disabledTools?: readonly string[];
    appendSystemPrompt?: boolean;
  };
};

export function shouldAttachChiefOfStaffTools(request: SessionOpenLike): boolean {
  if (request.purpose !== "interactive") return false;
  if (request.background) return false;
  if (request.capabilities?.tools === false) return false;
  for (const label of FOLIO_STAGE_LABELS) {
    const value = request.labels[label];
    if (typeof value === "string" && value.trim().length > 0) return false;
  }
  return true;
}

export async function toolsAndPromptForSession(input: {
  request: SessionOpenLike;
  readEnabled: () => Promise<boolean>;
  tools: readonly AgentToolDefinition[];
}): Promise<{ tools: AgentToolDefinition[]; systemPrompt: string | null } | null> {
  if (!shouldAttachChiefOfStaffTools(input.request)) return null;
  if (!(await input.readEnabled())) return null;
  const disabled = new Set(input.request.capabilities?.disabledTools ?? []);
  const filteredTools = input.tools.filter((tool) => !disabled.has(tool.name));
  if (filteredTools.length === 0) return null;
  return {
    tools: filteredTools,
    systemPrompt:
      input.request.capabilities?.appendSystemPrompt === false ? null : CHIEF_OF_STAFF_SYSTEM_PROMPT,
  };
}

export interface ChiefOfStaffToolsDeps {
  readConfig: () => Promise<{
    stalledThresholdMinutes: number;
    includeBackground: boolean;
  }>;
}

export function buildChiefOfStaffTools(deps: ChiefOfStaffToolsDeps): AgentToolDefinition[] {
  const fleetBriefTool = defineAgentTool({
    name: "cos_fleet_brief",
    title: "幕僚长舰队态势简报",
    description:
      "只读查询 Paseo 实时会话舰队与多级子代理树，按优先级（待批权限 > 刚完工待审 > 报错阻塞 > 执行中 > 空闲）输出 Markdown 简报与结构化计数。",
    input: z.object({
      scope: z
        .enum(["all", "descendants", "workspace"])
        .default("all")
        .optional()
        .describe("查询范围：all（全部会话）、descendants（仅当前会话的子/孙代理树）、workspace（仅当前工作区）"),
      includeIdle: z.boolean().default(false).optional().describe("是否在简报正文中展开空闲会话，默认 false"),
      includePeek: z
        .boolean()
        .default(false)
        .optional()
        .describe("是否顺带窥视前 5 个高优/运行中会话的最新回合摘要，默认 false"),
      maxAgentsPerBucket: z
        .number()
        .int()
        .min(1)
        .max(50)
        .default(15)
        .optional()
        .describe("每个优先级分桶最多展示的会话数，默认 15"),
    }),
    async execute(input, context) {
      try {
        const cfg = await deps.readConfig().catch(() => ({
          stalledThresholdMinutes: DEFAULT_STALLED_THRESHOLD_MINUTES,
          includeBackground: false,
        }));
        const scope = input.scope ?? "all";
        const rootAgentId = scope === "descendants" ? context.agent.id : undefined;
        const workspaceId =
          scope === "workspace" && context.agent.workspaceId ? context.agent.workspaceId : undefined;
        const scopeLabel =
          scope === "descendants"
            ? `本会话委派树 (${context.agent.title || context.agent.id.slice(0, 10)})`
            : scope === "workspace"
              ? workspaceId
                ? "当前工作区"
                : "全局舰队（当前会话未绑定工作区，已回退至全局）"
              : "全局舰队";

        const brief = await generateExecutiveBrief(context.paseo, {
          rootAgentId,
          workspaceId,
          includeIdle: input.includeIdle ?? false,
          includeBackground: cfg.includeBackground,
          includePeek: input.includePeek ?? false,
          stalledMinutes: cfg.stalledThresholdMinutes,
          maxAgentsPerBucket: input.maxAgentsPerBucket ?? 15,
          scopeLabel,
        });

        return {
          text: brief.markdown,
          structuredContent: {
            scope,
            title: brief.title,
            generatedAt: brief.generatedAt,
            counts: brief.counts,
            attentionTotal: brief.attentionTotal,
            activeTotal: brief.snapshot.activeTotal,
            totalAgents: brief.totalAgents,
            truncated: brief.snapshot.truncated,
            agents: brief.snapshot.agents.map((a) => ({
              id: a.id,
              title: a.title,
              bucket: a.bucket,
              bucketReason: a.bucketReason,
              status: a.status,
              model: a.model,
              workspaceName: a.workspaceName,
              parentAgentId: a.resolvedParentId ?? a.parentAgentId,
              depth: a.depth,
              descendantCount: a.descendantCount,
              contextUsagePercent: a.tokenUsage.contextUsagePercent,
              elapsedMs: a.elapsedMs,
              ...(brief.peekSummaries[a.id] ? { latestTurnSummary: brief.peekSummaries[a.id] } : {}),
            })),
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          text: `生成舰队简报失败：${message}`,
          isError: true,
        };
      }
    },
  });

  return [fleetBriefTool];
}
