import type { PluginServerContext } from "@getpaseo/plugin/server";
import { buildChiefOfStaffTools, toolsAndPromptForSession } from "./server/agent-tools.js";
import {
  fetchFleetSnapshot,
  generateExecutiveBrief,
  peekAgentLatestTurn,
  searchBriefAttachments,
} from "./server/briefing.js";
import {
  DEFAULT_STALLED_THRESHOLD_MINUTES,
  chiefOfStaffSettings,
  cosAgentPeekRpc,
  cosBriefGenerateRpc,
  cosFleetSnapshotRpc,
  cosSearchAttachmentsRpc,
} from "./shared/contract.js";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(chiefOfStaffSettings);

  async function readConfig() {
    try {
      const read = await settings.read();
      if (read.status === "ready") {
        return {
          enableAgentTools: read.values.enableAgentTools,
          stalledThresholdMinutes: read.values.stalledThresholdMinutes,
          includeBackground: read.values.includeBackground,
        };
      }
    } catch (err) {
      console.error(
        "[chief-of-staff] failed to read plugin settings:",
        err instanceof Error ? err.message : String(err),
      );
    }
    return {
      enableAgentTools: false,
      stalledThresholdMinutes: DEFAULT_STALLED_THRESHOLD_MINUTES,
      includeBackground: false,
    };
  }

  server.handle(cosFleetSnapshotRpc, async (input, context) => {
    const cfg = await readConfig();
    return fetchFleetSnapshot(context.paseo, {
      rootAgentId: input.rootAgentId,
      workspaceId: input.workspaceId,
      includeIdle: input.includeIdle ?? true,
      includeBackground: input.includeBackground ?? cfg.includeBackground,
      stalledMinutes: input.stalledMinutes ?? cfg.stalledThresholdMinutes,
    });
  });

  server.handle(cosAgentPeekRpc, async (input, context) => {
    const cfg = await readConfig();
    return peekAgentLatestTurn(context.paseo, {
      agentId: input.agentId,
      maxChars: input.maxChars,
      stalledMinutes: cfg.stalledThresholdMinutes,
    });
  });

  server.handle(cosBriefGenerateRpc, async (input, context) => {
    const cfg = await readConfig();
    const result = await generateExecutiveBrief(context.paseo, {
      rootAgentId: input.rootAgentId,
      workspaceId: input.workspaceId,
      includeIdle: input.includeIdle ?? false,
      includeBackground: input.includeBackground ?? cfg.includeBackground,
      maxAgentsPerBucket: input.maxAgentsPerBucket,
      attentionOnly: input.attentionOnly ?? false,
      stalledMinutes: cfg.stalledThresholdMinutes,
    });
    return {
      title: result.title,
      markdown: result.markdown,
      generatedAt: result.generatedAt,
      counts: result.counts,
      attentionTotal: result.attentionTotal,
      totalAgents: result.totalAgents,
    };
  });

  server.handle(cosSearchAttachmentsRpc, async (input, context) => {
    const cfg = await readConfig();
    const items = await searchBriefAttachments(context.paseo, input.query, {
      includeBackground: cfg.includeBackground,
      stalledMinutes: cfg.stalledThresholdMinutes,
    });
    return { items };
  });

  const tools = buildChiefOfStaffTools({
    readConfig: async () => {
      const cfg = await readConfig();
      return {
        stalledThresholdMinutes: cfg.stalledThresholdMinutes,
        includeBackground: cfg.includeBackground,
      };
    },
  });

  const offHook = server.addHook("agent.open.before", async ({ request }, context) => {
    const attached = await toolsAndPromptForSession({
      request,
      readEnabled: async () => {
        if (context?.signal?.aborted) return false;
        const cfg = await readConfig();
        return cfg.enableAgentTools;
      },
      tools,
    });
    if (!attached) return;
    return {
      ...request,
      tools: [...request.tools, ...attached.tools],
      ...(attached.systemPrompt
        ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), attached.systemPrompt] }
        : {}),
    };
  });

  return () => {
    offHook();
  };
}
