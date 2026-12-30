import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import type {
  FolioCreateMetaResult,
  FolioCreateTaskInput,
  FolioCreateTaskResult,
  FolioStatus,
} from "../shared/contract.js";
import { attachOutcome, pickAttachFields, startOutcome, taskCardData, wakeOutcome } from "../shared/create.js";
import {
  buildShortcutsSystemPrompt,
  filterValidToolShortcuts,
  missingTemplateMessage,
  type FolioTemplateShortcut,
} from "../shared/template-shortcuts.js";
import { FOLIO_STAGE_LABELS, hasFolioStageLabel } from "../shared/wake.js";
import type { TrustedToolCaller } from "./creation-watch.js";
import { readHostIdentity } from "./host.js";
import { appendTaskCard } from "./timeline.js";

export { FOLIO_STAGE_LABELS };

export type SessionOpenCapabilitiesLike = {
  readonly tools?: boolean;
  readonly disabledTools?: readonly string[];
  readonly appendSystemPrompt?: boolean;
  readonly mcpServers?: boolean;
};

export type SessionOpenLike = {
  purpose: string;
  background: boolean;
  labels: Readonly<Record<string, string>>;
  capabilities?: SessionOpenCapabilitiesLike;
  appendSystemPrompt?: readonly string[];
};

/** Folio stage agents, background agents, history sessions and non-interactive opens never get write tools. */
export function shouldAttachFolioTools(request: SessionOpenLike): boolean {
  if (request.purpose !== "interactive") return false;
  if (request.background) return false;
  if (hasFolioStageLabel(request.labels)) return false;
  return true;
}

/** Reads the settings switch only after the isolation checks pass. */
export async function toolsForSession(input: {
  request: SessionOpenLike;
  readEnabled: () => Promise<boolean>;
  tools: readonly AgentToolDefinition[];
}): Promise<AgentToolDefinition[] | null> {
  if (!shouldAttachFolioTools(input.request)) return null;
  if (!(await input.readEnabled())) return null;
  return [...input.tools];
}

export type SessionOpenInjection = {
  tools: AgentToolDefinition[];
  systemPrompt: string | null;
};

export type SessionInjectionSettings = {
  enabled: boolean;
  shortcuts: readonly FolioTemplateShortcut[];
};

/** Prepares tools and a compact trigger prompt for eligible interactive opens with zero network I/O. */
export async function sessionInjectionForOpen(input: {
  request: SessionOpenLike;
  readSettings: () => Promise<SessionInjectionSettings | null>;
  deps: FolioToolDeps;
  baseTools?: readonly AgentToolDefinition[];
}): Promise<SessionOpenInjection | null> {
  if (!shouldAttachFolioTools(input.request)) return null;
  if (input.request.capabilities?.tools === false) return null;
  const settings = await input.readSettings();
  if (!settings || !settings.enabled) return null;

  const disabled = new Set(input.request.capabilities?.disabledTools ?? []);
  const baseTools = (input.baseTools ?? buildFolioTools(input.deps)).filter(
    (tool) => !disabled.has(tool.name),
  );
  const validShortcuts = filterValidToolShortcuts(settings.shortcuts);
  const mountedShortcuts = validShortcuts.filter((shortcut) => !disabled.has(shortcut.toolName));
  const shortcutTools = mountedShortcuts.map((shortcut) => buildShortcutTool(shortcut, input.deps));
  const tools = [...baseTools, ...shortcutTools];
  const systemPrompt =
    mountedShortcuts.length > 0 && input.request.capabilities?.appendSystemPrompt !== false
      ? buildShortcutsSystemPrompt(mountedShortcuts)
      : null;

  if (tools.length === 0 && !systemPrompt) return null;
  return { tools, systemPrompt };
}

const attachSessionToolInput = z
  .object({
    agentId: z
      .string()
      .optional()
      .describe(
        "待关联的已有 Paseo 会话 ID；省略时默认绑定当前对话会话。若要关联派生的 worktree 子代理，请显式传入该子代理的 agentId",
      ),
    workspaceId: z
      .string()
      .optional()
      .describe(
        "可选，目标会话所属工作区 ID（用于 Folio 在线校验）。关联其他子代理时切勿填入父会话工作区 ID；省略时仅自关联当前会话自动填充当前工作区",
      ),
    connectionId: z.string().optional().describe("可选，显式指定 Folio 主机连接 ID"),
    templateStageId: z
      .string()
      .optional()
      .describe(
        "目标模板中的普通 Agent 阶段 ID（取自 folio_list_projects 的 stages，排除 allowAgentDispatch=true 的分发阶段）；省略时默认模板首阶段",
      ),
    mode: z
      .enum(["adopt", "deliver"])
      .optional()
      .describe(
        "关联模式：adopt=接管继续（默认，会话仍在推进或待接入当前阶段）；deliver=已交付推进（直接将该阶段标记为已交付并推进至后续阶段）",
      ),
    summary: z.string().max(20000).optional().describe("交付摘要（0–20000 字），仅 mode='deliver' 时允许非空"),
    nextAction: z.string().max(500).optional().describe("可选的下一步说明（0–500 字）"),
  })
  .optional()
  .describe(
    "可选：一步将已有 Paseo 会话关联到指定流程阶段（需模板支持且 autoStart=true）。先用 folio_list_projects 检查 supportsAttachSession 与有序阶段清单。",
  );

const createTaskToolInput = z.object({
  title: z.string().min(1).max(160).describe("任务标题，1 到 160 字，用简洁的结果描述"),
  projectId: z.string().optional().describe("所属项目 id；不确定时先调用 folio_list_projects。省略则直接落入 Folio 站点默认项目，不再按工作区目录推断"),
  description: z.string().optional().describe("写给人类看的简洁说明：背景、目标、范围；不要贴大段代码或日志"),
  acceptanceCriteria: z.string().optional().describe("可观察的验收标准，简洁分条"),
  nextAction: z.string().optional().describe("立即下一步"),
  priority: z.string().optional().describe("优先级文本，可为空"),
  templateId: z.string().optional().describe("流程模板 id；省略时用项目默认模板，空字符串表示不使用流程模板"),
  autoStart: z.boolean().optional().describe("是否创建后立即尝试启动流程，默认 true；用户要求仅记待办时传 false"),
  wakeOnComplete: z
    .boolean()
    .optional()
    .describe("任务到达终态（已完成/已关闭/已失败/已阻塞）后是否自动排队唤醒当前对话，默认 true；用户要求不要唤醒时传 false"),
  attachSession: attachSessionToolInput,
});

export type FolioToolDeps = {
  loadMeta: (signal?: AbortSignal) => Promise<{ site: FolioStatus; meta: FolioCreateMetaResult }>;
  createTask: (
    input: FolioCreateTaskInput,
    signal?: AbortSignal,
    paseo?: unknown,
    trustedCaller?: TrustedToolCaller,
  ) => Promise<{ site: FolioStatus; result: FolioCreateTaskResult }>;
  appendTimelineCard?: (
    context: { paseo: unknown; agentId: string },
    item: Parameters<Parameters<typeof appendTaskCard>[0]>[0],
  ) => Promise<unknown>;
  hostLookupTimeoutMs?: number;
};

const shortcutToolInput = z.object({
  title: z.string().min(1).max(160).describe("任务标题，1 到 160 字，用简洁的结果描述"),
  description: z.string().optional().describe("写给人类看的简洁说明：背景、目标、范围；不要贴大段代码或日志"),
  acceptanceCriteria: z.string().optional().describe("可观察的验收标准，简洁分条"),
  nextAction: z.string().optional().describe("立即下一步"),
  priority: z.string().optional().describe("优先级文本，可为空"),
  projectId: z.string().optional().describe("所属项目 id；省略则使用快捷映射预设项目，留空则直接落入 Folio 站点默认项目，不再按工作区目录推断"),
  autoStart: z.boolean().optional().describe("是否创建后立即尝试启动流程；省略时按快捷映射默认设置"),
  wakeOnComplete: z
    .boolean()
    .optional()
    .describe("任务到达终态（已完成/已关闭/已失败/已阻塞）后是否自动排队唤醒当前对话，默认 true；用户要求不要唤醒时传 false"),
  attachSession: attachSessionToolInput,
});

function formatAttachSummaryLines(fields: ReturnType<typeof pickAttachFields>): string[] {
  const attach = attachOutcome(fields);
  if (!attach) return [];
  const headParts = [attach.stageText, attach.modeLabel, attach.skippedText].filter(Boolean);
  return [
    headParts.length > 0 ? `阶段关联：${headParts.join(" · ")}` : "",
    attach.workflowText ? `流程状态：${attach.workflowText}` : "",
    attach.warningText ? `标签同步告警：${attach.warningText}` : "",
  ].filter(Boolean);
}

function isMissingTemplateError(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed || trimmed.includes("快捷映射")) return false;
  if (/阶段|attach|bad_stage|no_template|templateStageId/i.test(trimmed)) return false;
  return /template\s+not\s*found|bad_template|unknown\s+template|流程模板.*(?:不存在|已删除)|模板不存在|模板已删除/i.test(
    trimmed,
  );
}

export function buildShortcutTool(shortcut: FolioTemplateShortcut, deps: FolioToolDeps): AgentToolDefinition {
  const displayName = shortcut.templateName || shortcut.templateId;
  const descriptionParts = [
    `直接绑定 Folio 流程模板「${displayName}」（${shortcut.templateId}）创建任务${shortcut.autoStart ? "并尝试立即启动流程" : "（默认仅记待办）"}，完成后自动在当前对话时间线插入任务状态卡片。`,
    shortcut.triggerHint ? `适用场景：${shortcut.triggerHint}` : "",
    "无需先调用 folio_list_projects 查询模板列表；先用自然语言总结需求再填入 description 和 acceptanceCriteria。",
  ].filter(Boolean);

  return defineAgentTool({
    name: shortcut.toolName,
    title: `发起：${displayName}`,
    description: descriptionParts.join(" "),
    input: shortcutToolInput,
    async execute(input, context) {
      const autoStart = input.autoStart ?? shortcut.autoStart;
      const wakeOnComplete = input.wakeOnComplete ?? true;
      const projectId = input.projectId?.trim() || shortcut.defaultProjectId.trim() || undefined;
      const host = await readHostIdentity(context.paseo, {
        timeoutMs: deps.hostLookupTimeoutMs,
        signal: context.signal,
      });
      const { site, result } = await deps.createTask(
        {
          title: input.title,
          projectId,
          description: input.description,
          acceptanceCriteria: input.acceptanceCriteria,
          nextAction: input.nextAction,
          priority: input.priority,
          templateId: shortcut.templateId,
          autoStart,
          wakeOnComplete,
          ...(input.attachSession ? { attachSession: input.attachSession } : {}),
          verifyTemplateExists: true,
          shortcutLabel: shortcut.toolName,
          workspacePath: context.agent.cwd,
          agentId: context.agent.id,
          agentTitle: context.agent.title ?? undefined,
          workspaceId: context.agent.workspaceId ?? undefined,
          ...(host.hostId ? { hostId: host.hostId } : {}),
          ...(host.hostLabel ? { hostLabel: host.hostLabel } : {}),
        },
        context.signal,
        context.paseo,
        {
          agentId: context.agent.id,
          background: context.agent.background,
          ...(host.hostId ? { hostId: host.hostId } : {}),
          hostLookupAttempted: true,
        },
      );
      if (result.state !== "created") {
        const message =
          result.state === "invalid_input" && isMissingTemplateError(result.message)
            ? missingTemplateMessage(shortcut.templateId, shortcut.toolName)
            : result.message;
        return { text: message, isError: true, structuredContent: { state: result.state, message } };
      }
      const wakeEnabled = result.wakeRegistered;
      const wakeStatus = result.wakeStatus;
      const wakeNote = result.wakeNote;
      const attachFields = pickAttachFields(result);
      const card = taskCardData({
        task: result.task,
        started: result.started,
        autoStart: result.autoStart,
        startError: result.startError,
        folioUrl: site.url,
        ...(wakeEnabled !== undefined ? { wakeEnabled } : {}),
        ...(wakeStatus !== undefined ? { wakeStatus } : {}),
        ...(wakeNote !== undefined ? { wakeNote } : {}),
        ...attachFields,
      });
      const timelineWarning = await appendTaskCard(
        async (item) => {
          if (deps.appendTimelineCard) {
            await deps.appendTimelineCard({ paseo: context.paseo, agentId: context.agent.id }, item);
            return;
          }
          const agentRef = context.paseo?.agents?.ref?.(context.agent.id);
          if (!agentRef?.timeline?.append) throw new Error("timeline unavailable");
          await agentRef.timeline.append(item);
        },
        card,
      );
      const outcome = startOutcome(card);
      const wakeInfo =
        wakeEnabled !== undefined || wakeStatus !== undefined || wakeNote !== undefined
          ? wakeOutcome({ wakeEnabled, wakeStatus, wakeNote })
          : null;
      const lines = [
        `已创建 Folio 任务 ${card.taskId}：${card.title}`,
        `流程模板：${displayName}`,
        `项目：${card.projectName || "未命名项目"}`,
        `启动状态：${outcome.label}，${outcome.detail}`,
        ...formatAttachSummaryLines(attachFields),
        wakeInfo ? `完成唤醒：${wakeInfo.label}，${wakeInfo.detail}` : "",
        card.folioUrl ? `站点：${card.folioUrl}` : "",
        timelineWarning ? `提示：${timelineWarning}` : "",
      ].filter(Boolean);
      return {
        text: lines.join("\n"),
        structuredContent: {
          state: "created",
          taskId: card.taskId,
          title: card.title,
          templateId: shortcut.templateId,
          templateName: displayName,
          projectName: card.projectName,
          started: card.started,
          autoStart: card.autoStart,
          startError: card.startError,
          startLabel: outcome.label,
          startDetail: outcome.detail,
          folioUrl: card.folioUrl,
          timelineWarning,
          ...attachFields,
          ...(wakeEnabled !== undefined ? { wakeRegistered: wakeEnabled } : {}),
          ...(wakeStatus !== undefined ? { wakeStatus } : {}),
          ...(wakeNote !== undefined ? { wakeNote } : {}),
          ...(wakeInfo ? { wakeLabel: wakeInfo.label } : {}),
        },
      };
    },
  });
}

export function buildFolioTools(deps: FolioToolDeps): AgentToolDefinition[] {
  const listProjects = defineAgentTool({
    name: "folio_list_projects",
    title: "列出 Folio 项目",
    description:
      "查询已配置 Folio 站点的项目和流程模板，用来决定新建任务所属的项目与模板。只读，不创建任务。",
    input: z.object({}),
    async execute(_input, context) {
      const { site, meta } = await deps.loadMeta(context.signal);
      if (meta.state !== "ready") {
        return { text: meta.message, isError: true, structuredContent: { state: meta.state, message: meta.message } };
      }
      const payload = {
        siteUrl: site.url,
        supportsAttachSession: meta.supportsAttachSession ?? false,
        projects: meta.projects.map((project) => ({
          id: project.id,
          name: project.name,
          summary: project.summary,
          isDefault: project.isDefault,
          defaultTemplateId: project.defaultTemplateId,
          defaultCwd: project.defaultCwd,
          ...(project.defaultTemplateStages !== undefined
            ? { defaultTemplateStages: project.defaultTemplateStages }
            : {}),
        })),
        templates: meta.templates.map((template) => ({
          id: template.id,
          name: template.name,
          ...(template.stages !== undefined ? { stages: template.stages } : {}),
        })),
      };
      return { text: JSON.stringify(payload), structuredContent: payload };
    },
  });

  const createTask = defineAgentTool({
    name: "folio_create_task",
    title: "创建 Folio 任务",
    description:
      "在当前已配置的 Folio 站点创建任务。默认 autoStart 为 true，会立即尝试启动流程；用户明确说仅记待办或不要启动时传 autoStart=false。先用自然语言总结讨论，把简洁的说明与验收标准填入 description 和 acceptanceCriteria；不确定项目时先调用 folio_list_projects。",
    input: createTaskToolInput,
    async execute(input, context) {
      const autoStart = input.autoStart ?? true;
      const wakeOnComplete = input.wakeOnComplete ?? true;
      const host = await readHostIdentity(context.paseo, {
        timeoutMs: deps.hostLookupTimeoutMs,
        signal: context.signal,
      });
      const { site, result } = await deps.createTask(
        {
          title: input.title,
          projectId: input.projectId,
          description: input.description,
          acceptanceCriteria: input.acceptanceCriteria,
          nextAction: input.nextAction,
          priority: input.priority,
          templateId: input.templateId,
          autoStart,
          wakeOnComplete,
          ...(input.attachSession ? { attachSession: input.attachSession } : {}),
          workspacePath: context.agent.cwd,
          agentId: context.agent.id,
          agentTitle: context.agent.title ?? undefined,
          workspaceId: context.agent.workspaceId ?? undefined,
          ...(host.hostId ? { hostId: host.hostId } : {}),
          ...(host.hostLabel ? { hostLabel: host.hostLabel } : {}),
        },
        context.signal,
        context.paseo,
        {
          agentId: context.agent.id,
          background: context.agent.background,
          ...(host.hostId ? { hostId: host.hostId } : {}),
          hostLookupAttempted: true,
        },
      );
      if (result.state !== "created") {
        return { text: result.message, isError: true, structuredContent: { state: result.state, message: result.message } };
      }
      const wakeEnabled = result.wakeRegistered;
      const wakeStatus = result.wakeStatus;
      const wakeNote = result.wakeNote;
      const attachFields = pickAttachFields(result);
      const card = taskCardData({
        task: result.task,
        started: result.started,
        autoStart: result.autoStart,
        startError: result.startError,
        folioUrl: site.url,
        ...(wakeEnabled !== undefined ? { wakeEnabled } : {}),
        ...(wakeStatus !== undefined ? { wakeStatus } : {}),
        ...(wakeNote !== undefined ? { wakeNote } : {}),
        ...attachFields,
      });
      const outcome = startOutcome(card);
      const wakeInfo =
        wakeEnabled !== undefined || wakeStatus !== undefined || wakeNote !== undefined
          ? wakeOutcome({ wakeEnabled, wakeStatus, wakeNote })
          : null;
      const lines = [
        `已创建 Folio 任务 ${card.taskId}：${card.title}`,
        `项目：${card.projectName || "未命名项目"}`,
        `启动状态：${outcome.label}，${outcome.detail}`,
        ...formatAttachSummaryLines(attachFields),
        wakeInfo ? `完成唤醒：${wakeInfo.label}，${wakeInfo.detail}` : "",
        card.folioUrl ? `站点：${card.folioUrl}` : "",
      ].filter(Boolean);
      return {
        text: lines.join("\n"),
        structuredContent: {
          state: "created",
          taskId: card.taskId,
          title: card.title,
          projectName: card.projectName,
          started: card.started,
          autoStart: card.autoStart,
          startError: card.startError,
          startLabel: outcome.label,
          startDetail: outcome.detail,
          folioUrl: card.folioUrl,
          ...attachFields,
          ...(wakeEnabled !== undefined ? { wakeRegistered: wakeEnabled } : {}),
          ...(wakeStatus !== undefined ? { wakeStatus } : {}),
          ...(wakeNote !== undefined ? { wakeNote } : {}),
          ...(wakeInfo ? { wakeLabel: wakeInfo.label } : {}),
        },
      };
    },
  });

  return [listProjects, createTask];
}
