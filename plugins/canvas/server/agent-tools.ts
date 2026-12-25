import crypto from "node:crypto";
import { defineAgentTool, type AgentToolContext, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  FOLIO_TASK_ID_LABEL,
  MAX_ASSET_BYTES,
  MAX_CARD_ASSETS_TOTAL_BYTES,
  MAX_EDITS_PER_PATCH,
  MAX_RESOLVED_IDS_PER_PATCH,
  assetIdSchema,
  cardIdSchema,
  type CanvasCardAsset,
} from "../shared/contract.js";
import { decodeDataImageToBytes, resolveAndReadWorkspaceImage } from "./assets.js";
import type { CanvasEventBus } from "./events.js";
import {
  FolioExportError,
  FolioStageSessionRegistry,
  prepareHtmlExportPayload,
  prepareImageExportPayload,
  redactFolioSecrets,
  resolveFolioCredentials,
  uploadFolioAttachment,
  validateFolioTaskId,
  type UploadFolioAttachmentResult,
} from "./folio-export.js";
import { buildReviewCardHtml, createReviewCardInputSchema } from "./review-templates.js";
import type { CanvasStore, CreateCardAssetInput } from "./storage.js";
import { appendCanvasCard } from "./timeline.js";

export const FOLIO_STAGE_LABELS = [
  "folio.task_id",
  "folio.run_id",
  "folio.stage_id",
  "folio.spawn_nonce",
] as const;

export const CANVAS_SYSTEM_PROMPT = [
  "你拥有 Paseo Canvas 可视化画布工具（canvas_create / canvas_create_review / canvas_read / canvas_patch / canvas_get_annotations），用于在对话流内渲染可交互 UI 原型、卡片与可视化图表，并接收用户的语义点选/框选批注。",
  "使用约定：",
  "1. 仅在用户希望查看可视化原型、交互界面、卡片、表格或图表时调用 canvas_create；生成自包含 HTML/CSS/JS（避免依赖外网 CDN），可使用 CSS 变量 var(--paseo-surface-0/1/2)、var(--paseo-border)、var(--paseo-foreground)、var(--paseo-foreground-muted)、var(--paseo-accent) 自动适配深浅主题。",
  "2. 需要对比图片/视频样片（支持时间码打点与 A/B 切换）或展示结构化方案决策卡时，优先调用 canvas_create_review；本地工作区高清截图优先通过 filePath 传入（仅支持 cwd 内的 PNG/JPEG/WebP/GIF/AVIF，单图上限 8 MiB / 单卡总上限 24 MiB），插件会安全复制托管到卡片私有目录，随后即可清理工作区临时截图而不影响卡片查看。自定义 HTML 中也可使用 data-canvas-decision-option=\"<id>\" 声明可提交决策项。",
  "3. 为主要逻辑组件添加语义属性：data-canvas-id（唯一稳定标识）、data-canvas-label（简洁中文/语义名称）、data-canvas-role（可选角色如 card/cta-button/chart）及可选 data-canvas-meta（JSON 对象），方便用户点选吸附整个逻辑对象。",
  "4. 收到画布批注反馈时：若消息已列出待处理批注，直接依据消息处理，无需重复调用 canvas_get_annotations；纯方案拍板或媒体时间码审片反馈应直接推进对应工作，无需重读或改写画布 HTML；需要修改画布时，若上下文已有当前版本 HTML 源码则直接乐观调用 canvas_patch（局部 edits + resolvedAnnotationIds），仅当上下文缺少源码（如模板生成/跨会话/压缩后）或 patch 匹配失败时再调用 canvas_read 补读。",
].join("\n");

export const FOLIO_STAGE_CANVAS_SYSTEM_PROMPT = [
  "你当前处于 Folio 阶段会话。Paseo Canvas 在此仅作为可选的「交互草稿精修工坊」（可用工具：canvas_create / canvas_read / canvas_patch / canvas_get_annotations / canvas_export_folio_attachment），用于人机高频点选/框选迭代草稿，不提供也不替代 Folio 的正式审阅与拍板流程。",
  "使用约定：",
  "1. 仅在需要通过对话内点选/框选高频打磨交互 HTML 草稿时调用 canvas_create；生成自包含 HTML/CSS/JS（避免依赖外网 CDN），可使用 CSS 变量 var(--paseo-surface-0/1/2)、var(--paseo-border)、var(--paseo-foreground)、var(--paseo-foreground-muted)、var(--paseo-accent) 自动适配深浅主题。",
  "2. 正式看图、原型提审与方案拍板必须上传 Folio 附件并走 submit_review_brief；禁止在 Canvas HTML 中自建竞争性 data-canvas-decision-option 拍板门禁，也禁止把 Folio 附件下载拷贝进 Canvas 制造重复搬运。",
  "3. 精修定稿后，调用 canvas_export_folio_attachment 将当前画布单向入库为当前绑定 Folio 任务的附件（默认导出自包含 HTML 草稿并自动内联 <= 2 MiB 的托管图片；若需单图导出请传入 assetId，单图上限 8 MiB）。该工具不会向项目 Git 仓库写入临时文件，也不调用任何 Folio 审批或推进接口。",
  "4. 为主要逻辑组件添加语义属性：data-canvas-id（唯一稳定标识）、data-canvas-label（简洁中文/语义名称）、data-canvas-role（可选角色如 card/cta-button/chart）及可选 data-canvas-meta（JSON 对象）。收到画布批注反馈时，若上下文已有当前版本 HTML 源码请直接乐观调用 canvas_patch（局部 edits + resolvedAnnotationIds）；缺少源码或匹配失败时再调用 canvas_read 补读。",
].join("\n");

const ORDINARY_CANVAS_TOOL_NAMES = new Set<string>([
  "canvas_create",
  "canvas_create_review",
  "canvas_read",
  "canvas_patch",
  "canvas_get_annotations",
]);

const FOLIO_STAGE_CANVAS_TOOL_NAMES = new Set<string>([
  "canvas_create",
  "canvas_read",
  "canvas_patch",
  "canvas_get_annotations",
  "canvas_export_folio_attachment",
]);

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

export interface CanvasToolPolicy {
  enableAgentTools: boolean;
  allowFolioStageAgents: boolean;
}

export function isFolioStageSession(request: Pick<SessionOpenLike, "labels">): boolean {
  for (const label of FOLIO_STAGE_LABELS) {
    const value = request.labels[label];
    if (typeof value === "string" && value.trim().length > 0) return true;
  }
  return false;
}

export function shouldAttachCanvasTools(
  request: SessionOpenLike,
  options?: { allowFolioStageAgents?: boolean },
): boolean {
  if (request.purpose !== "interactive") return false;
  if (request.background) return false;
  if (request.capabilities?.tools === false) return false;
  if (isFolioStageSession(request) && options?.allowFolioStageAgents !== true) {
    return false;
  }
  return true;
}

export async function toolsAndPromptForSession(input: {
  request: SessionOpenLike;
  readPolicy?: () => Promise<CanvasToolPolicy>;
  readEnabled?: () => Promise<boolean>;
  tools: readonly AgentToolDefinition[];
}): Promise<{ tools: AgentToolDefinition[]; systemPrompt: string | null } | null> {
  if (input.request.purpose !== "interactive") return null;
  if (input.request.background) return null;
  if (input.request.capabilities?.tools === false) return null;

  let policy: CanvasToolPolicy;
  if (input.readPolicy) {
    policy = await input.readPolicy();
  } else if (input.readEnabled) {
    policy = {
      enableAgentTools: await input.readEnabled(),
      allowFolioStageAgents: false,
    };
  } else {
    return null;
  }

  if (policy.enableAgentTools !== true) return null;
  if (!shouldAttachCanvasTools(input.request, { allowFolioStageAgents: policy.allowFolioStageAgents })) {
    return null;
  }
  const isFolio = isFolioStageSession(input.request);
  const allowedNames = isFolio ? FOLIO_STAGE_CANVAS_TOOL_NAMES : ORDINARY_CANVAS_TOOL_NAMES;
  const disabled = new Set(input.request.capabilities?.disabledTools ?? []);
  const filteredTools = input.tools.filter(
    (tool) => allowedNames.has(tool.name) && !disabled.has(tool.name),
  );
  if (filteredTools.length === 0) return null;
  const selectedPrompt = isFolio ? FOLIO_STAGE_CANVAS_SYSTEM_PROMPT : CANVAS_SYSTEM_PROMPT;
  return {
    tools: filteredTools,
    systemPrompt: input.request.capabilities?.appendSystemPrompt === false ? null : selectedPrompt,
  };
}

export interface AgentLabelReader {
  agents?: {
    ref?: (id: string) => {
      current?: () => { labels?: Readonly<Record<string, string>> } | null;
      refresh?: () => Promise<{ agent?: { labels?: Readonly<Record<string, string>> } } | null>;
    };
  };
}

async function lookupAgentFolioTaskId(
  agentId: string | null | undefined,
  registry: FolioStageSessionRegistry | undefined,
  paseo: AgentLabelReader | undefined,
): Promise<string | undefined> {
  const id = typeof agentId === "string" ? agentId.trim() : "";
  if (!id) return undefined;
  const fromRegistry = registry?.getTaskId(id);
  if (fromRegistry) return fromRegistry;

  const ref = paseo?.agents?.ref?.(id);
  if (!ref) return undefined;
  try {
    const cur = ref.current?.();
    const curLabel = cur?.labels?.[FOLIO_TASK_ID_LABEL];
    const parsedCur = validateFolioTaskId(curLabel);
    if (parsedCur.ok) return parsedCur.value;
    if (cur?.labels) return undefined;
  } catch {
    // Fall through to refresh.
  }
  if (typeof ref.refresh === "function") {
    try {
      const refreshed = await ref.refresh();
      const refreshedLabel = refreshed?.agent?.labels?.[FOLIO_TASK_ID_LABEL];
      const parsed = validateFolioTaskId(refreshedLabel);
      if (parsed.ok) return parsed.value;
    } catch {
      // Ignore refresh failure; caller falls back to card.folioTaskId.
    }
  }
  return undefined;
}

export interface ExportCanvasCardToFolioInput {
  store: CanvasStore;
  workspaceId: string;
  cardId: string;
  version?: number;
  assetId?: string;
  filename?: string;
  callerAgentId?: string;
  folioRegistry?: FolioStageSessionRegistry;
  paseo?: AgentLabelReader;
  env?: NodeJS.ProcessEnv;
  home?: string;
  readConfigFile?: (filePath: string) => Promise<string | null>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Authoritatively resolves the bound Folio taskId on the server (never accepting arbitrary taskId
 * from client input), prepares the HTML or single-image payload, resolves credentials without
 * duplicate Canvas settings, and performs a single no-redirect multipart upload to Folio.
 */
export async function exportCanvasCardToFolio(
  input: ExportCanvasCardToFolioInput,
): Promise<UploadFolioAttachmentResult> {
  const card = await input.store.getCard(input.workspaceId, input.cardId, input.version);
  if (!card) {
    throw new FolioExportError("not_found", `未找到画布 ${input.cardId}。`);
  }

  const cardTaskCheck = card.folioTaskId !== undefined ? validateFolioTaskId(card.folioTaskId) : null;
  if (cardTaskCheck && !cardTaskCheck.ok) {
    throw new FolioExportError("missing_task", cardTaskCheck.message);
  }
  const cardBoundTaskId = cardTaskCheck?.ok ? cardTaskCheck.value : undefined;

  const callerTaskId = input.callerAgentId
    ? await lookupAgentFolioTaskId(input.callerAgentId, input.folioRegistry, input.paseo)
    : undefined;
  const shouldLookupOwner = Boolean(
    card.agentId && (!callerTaskId || (!cardBoundTaskId && card.agentId !== input.callerAgentId)),
  );
  const ownerTaskId = shouldLookupOwner
    ? await lookupAgentFolioTaskId(card.agentId, input.folioRegistry, input.paseo)
    : undefined;

  if (callerTaskId && ownerTaskId && callerTaskId !== ownerTaskId) {
    throw new FolioExportError(
      "task_mismatch",
      `该画布归属于另一 Folio 任务（${ownerTaskId}），拒绝越权上传到当前任务（${callerTaskId}）。`,
    );
  }

  const sessionTaskId = callerTaskId ?? ownerTaskId;
  if (sessionTaskId && cardBoundTaskId && sessionTaskId !== cardBoundTaskId) {
    throw new FolioExportError(
      "task_mismatch",
      `该画布绑定到另一 Folio 任务（${cardBoundTaskId}），拒绝越权上传到当前任务（${sessionTaskId}）。`,
    );
  }

  const resolvedTaskId = sessionTaskId ?? cardBoundTaskId;
  const taskCheck = validateFolioTaskId(resolvedTaskId);
  if (!taskCheck.ok) {
    throw new FolioExportError("missing_task", taskCheck.message);
  }
  const taskId = taskCheck.value;

  const loadAsset = (assetId: string) => input.store.getAsset(input.workspaceId, input.cardId, assetId);
  const prepared = input.assetId
    ? await prepareImageExportPayload({
        title: card.title,
        cardId: card.cardId,
        assetId: input.assetId,
        explicitFilename: input.filename,
        loadAsset,
      })
    : await prepareHtmlExportPayload({
        html: card.html,
        title: card.title,
        cardId: card.cardId,
        version: card.activeVersion,
        explicitFilename: input.filename,
        loadAsset,
      });

  if (!prepared.ok) {
    throw prepared.error;
  }

  const credAgentId = callerTaskId ? input.callerAgentId : card.agentId;
  const stageCredentials = input.folioRegistry?.getCredentials(credAgentId, taskId) ?? null;

  const creds = await resolveFolioCredentials({
    stageCredentials,
    env: input.env,
    home: input.home,
    readConfigFile: input.readConfigFile,
  });
  if (!creds.ok) {
    throw creds.error;
  }

  const uploaded = await uploadFolioAttachment({
    credentials: creds.credentials,
    taskId,
    payload: prepared.payload,
    version: input.assetId ? undefined : card.activeVersion,
    assetId: input.assetId,
    fetchImpl: input.fetchImpl,
    timeoutMs: input.timeoutMs,
  });
  if (!uploaded.ok) {
    throw new FolioExportError(
      uploaded.error.code,
      redactFolioSecrets(uploaded.error.message, creds.credentials.token),
      uploaded.error.httpStatus,
    );
  }
  return uploaded.result;
}

function resolveAgentWorkspaceId(context: AgentToolContext): string {
  const wsId = context.agent.workspaceId?.trim();
  if (wsId) return wsId;
  const cwdHash = crypto.createHash("sha256").update(context.agent.cwd || context.agent.id).digest("hex").slice(0, 12);
  return `cwd_${cwdHash}`;
}

export interface CanvasToolsDeps {
  store: CanvasStore;
  events: CanvasEventBus;
  folioRegistry?: FolioStageSessionRegistry;
  env?: NodeJS.ProcessEnv;
  home?: string;
  readConfigFile?: (filePath: string) => Promise<string | null>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function buildCanvasTools(deps: CanvasToolsDeps): AgentToolDefinition[] {
  const createTool = defineAgentTool({
    name: "canvas_create",
    title: "创建可视化画布卡片",
    description:
      "在当前对话时间线中创建一个自包含的可交互 HTML 可视化卡片（v1），支持深浅主题与语义点选批注。不会向项目 Git 仓库写入文件。",
    input: z.object({
      title: z.string().trim().min(1).max(160).describe("卡片标题，例如「SaaS 定价方案卡片」"),
      html: z.string().min(1).describe("自包含 HTML/CSS/JS 内容；主要逻辑组件建议标注 data-canvas-id 与 data-canvas-label"),
      summary: z.string().max(240).optional().describe("v1 版本简要说明"),
    }),
    async execute(input, context) {
      const workspaceId = resolveAgentWorkspaceId(context);
      try {
        const folioTaskId = await lookupAgentFolioTaskId(
          context.agent.id,
          deps.folioRegistry,
          context.paseo as AgentLabelReader,
        );
        const card = await deps.store.createCard({
          workspaceId,
          agentId: context.agent.id,
          title: input.title,
          html: input.html,
          summary: input.summary,
          ...(folioTaskId ? { folioTaskId } : {}),
        });
        const timelineWarning = await appendCanvasCard(
          (item) => context.paseo.agents.ref(context.agent.id).timeline.append(item),
          {
            cardId: card.cardId,
            workspaceId: card.workspaceId,
            title: card.title,
            initialVersion: card.latestVersion,
            createdAt: card.createdAt,
          },
        );
        deps.events.emit({
          type: "card-updated",
          workspaceId: card.workspaceId,
          cardId: card.cardId,
          latestVersion: card.latestVersion,
          updatedAt: card.updatedAt,
        });
        const lines = [
          `已创建可视化画布「${card.title}」（${card.cardId}，v${card.latestVersion}）`,
          timelineWarning ? `注意：${timelineWarning}` : "已推送到当前对话时间线，用户可直接交互或切换「点选标注 / 框选」。",
        ];
        return {
          text: lines.join("\n"),
          structuredContent: {
            cardId: card.cardId,
            workspaceId: card.workspaceId,
            title: card.title,
            version: card.latestVersion,
            byteLength: card.versions[0]?.byteLength ?? 0,
            ...(timelineWarning ? { timelineWarning } : {}),
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { text: `创建画布失败：${message}`, isError: true };
      }
    },
  });

  const createReviewTool = defineAgentTool({
    name: "canvas_create_review",
    title: "创建多媒体/决策审阅卡片",
    description:
      "在当前对话时间线中创建自包含的多媒体审阅（支持图片/视频/音频 A/B 对比与时间码打点）或结构化方案决策卡片（含优缺点、风险徽章与推荐标记）。生成标准画布卡片，可无缝使用 canvas_read / canvas_patch / canvas_get_annotations。",
    input: createReviewCardInputSchema,
    async execute(input, context) {
      const workspaceId = resolveAgentWorkspaceId(context);
      try {
        const media = input.media ?? [];
        const stagedAssets: CreateCardAssetInput[] = [];
        const resolvedAssets = new Map<number, CanvasCardAsset>();
        let totalAssetBytes = 0;

        for (let idx = 0; idx < media.length; idx += 1) {
          const item = media[idx]!;
          let loaded:
            | { bytes: Uint8Array; mimeType: CanvasCardAsset["mimeType"]; byteLength: number; width?: number; height?: number }
            | null = null;
          if (item.filePath) {
            loaded = await resolveAndReadWorkspaceImage({
              cwd: context.agent.cwd,
              filePath: item.filePath,
              maxBytes: MAX_ASSET_BYTES,
            });
          } else if (item.kind === "image" && item.url && item.url.toLowerCase().startsWith("data:")) {
            loaded = decodeDataImageToBytes(item.url, MAX_ASSET_BYTES);
          }

          if (loaded) {
            totalAssetBytes += loaded.byteLength;
            if (totalAssetBytes > MAX_CARD_ASSETS_TOTAL_BYTES) {
              throw new Error(
                `单张审阅卡片图片总体积超出上限（最多 ${Math.round(MAX_CARD_ASSETS_TOTAL_BYTES / (1024 * 1024))} MiB）。`,
              );
            }
            const assetId = `ast_${crypto.randomBytes(6).toString("hex")}`;
            stagedAssets.push({
              assetId,
              mimeType: loaded.mimeType,
              bytes: loaded.bytes,
              ...(loaded.width !== undefined ? { width: loaded.width } : {}),
              ...(loaded.height !== undefined ? { height: loaded.height } : {}),
            });
            resolvedAssets.set(idx, {
              assetId,
              mimeType: loaded.mimeType,
              byteLength: loaded.byteLength,
              ...(loaded.width !== undefined ? { width: loaded.width } : {}),
              ...(loaded.height !== undefined ? { height: loaded.height } : {}),
            });
          }
        }

        const html = buildReviewCardHtml(input, { resolvedAssets });
        const mediaCount = media.length;
        const decisionCount = input.decisions?.length ?? 0;
        const defaultSummaryParts: string[] = [];
        if (mediaCount > 0) defaultSummaryParts.push(`${mediaCount} 项媒体`);
        if (decisionCount > 0) defaultSummaryParts.push(`${decisionCount} 个决策方案`);
        const folioTaskId = await lookupAgentFolioTaskId(
          context.agent.id,
          deps.folioRegistry,
          context.paseo as AgentLabelReader,
        );
        const card = await deps.store.createCard({
          workspaceId,
          agentId: context.agent.id,
          title: input.title,
          html,
          summary: input.summary?.trim() || `审阅卡片（${defaultSummaryParts.join("，")}）`,
          ...(folioTaskId ? { folioTaskId } : {}),
          ...(stagedAssets.length > 0 ? { assets: stagedAssets } : {}),
        });
        const timelineWarning = await appendCanvasCard(
          (item) => context.paseo.agents.ref(context.agent.id).timeline.append(item),
          {
            cardId: card.cardId,
            workspaceId: card.workspaceId,
            title: card.title,
            initialVersion: card.latestVersion,
            createdAt: card.createdAt,
          },
        );
        deps.events.emit({
          type: "card-updated",
          workspaceId: card.workspaceId,
          cardId: card.cardId,
          latestVersion: card.latestVersion,
          updatedAt: card.updatedAt,
        });
        const lines = [
          `已创建审阅画布「${card.title}」（${card.cardId}，v${card.latestVersion}，${defaultSummaryParts.join(" / ")}${stagedAssets.length > 0 ? `，已托管 ${stagedAssets.length} 张高清图片` : ""}）`,
          timelineWarning
            ? `注意：${timelineWarning}`
            : "已推送到当前对话时间线，用户可直接时间码打点、A/B 切换或点选方案提交反馈。",
        ];
        return {
          text: lines.join("\n"),
          structuredContent: {
            cardId: card.cardId,
            workspaceId: card.workspaceId,
            title: card.title,
            version: card.latestVersion,
            mediaCount,
            decisionCount,
            ...(stagedAssets.length > 0
              ? { assetCount: stagedAssets.length, totalAssetBytes }
              : {}),
            byteLength: card.versions[0]?.byteLength ?? 0,
            ...(timelineWarning ? { timelineWarning } : {}),
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { text: `创建审阅画布失败：${message}`, isError: true };
      }
    },
  });

  const readTool = defineAgentTool({
    name: "canvas_read",
    title: "读取画布源码与版本信息",
    description: "读取指定画布当前版本或历史版本的完整 HTML 源码、版本列表及批注统计。",
    input: z.object({
      cardId: cardIdSchema.describe("画布编号，例如 crd_..."),
      version: z.number().int().positive().optional().describe("要读取的版本号；省略则返回最新版本"),
    }),
    async execute(input, context) {
      const workspaceId = resolveAgentWorkspaceId(context);
      try {
        const card = await deps.store.getCard(workspaceId, input.cardId, input.version);
        if (!card) {
          return { text: `未找到画布 ${input.cardId}。`, isError: true };
        }
        const openCount = card.annotations.filter((a) => a.status === "open").length;
        const resolvedCount = card.annotations.length - openCount;
        const payload = {
          cardId: card.cardId,
          title: card.title,
          activeVersion: card.activeVersion,
          latestVersion: card.latestVersion,
          versions: card.versions,
          openAnnotationCount: openCount,
          resolvedAnnotationCount: resolvedCount,
          html: card.html,
        };
        return {
          text: `画布「${card.title}」(${card.cardId}) v${card.activeVersion}/${card.latestVersion}，待处理批注 ${openCount} 条。\n\n${card.html}`,
          structuredContent: payload,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { text: `读取画布失败：${message}`, isError: true };
      }
    },
  });

  const patchTool = defineAgentTool({
    name: "canvas_patch",
    title: "局部更新画布并发布新版本",
    description:
      "基于最新版本的画布源码执行结构化局部替换（推荐 edits）或可选全量替换（html），原子生成新版本（如 v2），并可将已处理的批注自动标记为已处理。",
    input: z.object({
      cardId: cardIdSchema.describe("画布编号，例如 crd_..."),
      edits: z
        .array(
          z.object({
            search: z.string().min(1).describe("当前最新版本 HTML 中的精确匹配片段"),
            replace: z.string().describe("替换后的 HTML 片段"),
            replaceAll: z.boolean().optional().describe("当片段出现多次且确需全部替换时传 true"),
          }),
        )
        .max(MAX_EDITS_PER_PATCH)
        .optional()
        .describe("推荐：按顺序执行的局部替换列表"),
      html: z.string().optional().describe("仅在需要整体重写时传入完整 HTML；不能与 edits 同时传入"),
      summary: z.string().max(240).optional().describe("本版本变更摘要"),
      resolvedAnnotationIds: z
        .array(z.string().min(1).max(100))
        .max(MAX_RESOLVED_IDS_PER_PATCH)
        .optional()
        .describe("本次修改已解决的批注 id 列表，将自动标记为 resolved 并关联到新版本"),
    }),
    async execute(input, context) {
      const workspaceId = resolveAgentWorkspaceId(context);
      try {
        const updated = await deps.store.patchCard({
          workspaceId,
          cardId: input.cardId,
          edits: input.edits,
          html: input.html,
          summary: input.summary,
          resolvedAnnotationIds: input.resolvedAnnotationIds,
        });
        deps.events.emit({
          type: "card-updated",
          workspaceId: updated.workspaceId,
          cardId: updated.cardId,
          latestVersion: updated.latestVersion,
          updatedAt: updated.updatedAt,
        });
        const remainingOpenAnnotations = updated.annotations.filter((a) => a.status === "open").length;
        const payload = {
          cardId: updated.cardId,
          title: updated.title,
          previousVersion: updated.previousVersion,
          version: updated.latestVersion,
          resolvedIds: updated.resolvedIds,
          missingAnnotationIds: updated.missingAnnotationIds,
          remainingOpenAnnotations,
          byteLength: updated.versions[updated.versions.length - 1]?.byteLength ?? 0,
        };
        const resolvedNote =
          updated.resolvedIds.length > 0 ? `，已自动核销 ${updated.resolvedIds.length} 条批注` : "";
        const missingNote =
          updated.missingAnnotationIds.length > 0
            ? `（未找到批注 ID：${updated.missingAnnotationIds.join(", ")}）`
            : "";
        return {
          text: `画布「${updated.title}」已发布 v${updated.latestVersion}${resolvedNote}${missingNote}（剩余待处理批注 ${remainingOpenAnnotations} 条）。`,
          structuredContent: payload,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { text: `更新画布失败：${message}`, isError: true };
      }
    },
  });

  const getAnnotationsTool = defineAgentTool({
    name: "canvas_get_annotations",
    title: "读取画布批注列表",
    description: "读取指定画布的待处理、已处理或全部批注，含编号、语义属性、DOM 选区与坐标框。",
    input: z.object({
      cardId: cardIdSchema.describe("画布编号，例如 crd_..."),
      status: z.enum(["open", "resolved", "all"]).default("open").optional().describe("筛选状态，默认 open"),
    }),
    async execute(input, context) {
      const workspaceId = resolveAgentWorkspaceId(context);
      try {
        const result = await deps.store.getAnnotations({
          workspaceId,
          cardId: input.cardId,
          status: input.status ?? "open",
        });
        const payload = {
          cardId: input.cardId,
          cardTitle: result.cardTitle,
          latestVersion: result.latestVersion,
          status: input.status ?? "open",
          annotations: result.annotations,
        };
        if (result.annotations.length === 0) {
          return {
            text: `画布「${result.cardTitle}」当前没有符合条件（${input.status ?? "open"}）的批注。`,
            structuredContent: payload,
          };
        }
        const summaryLines = result.annotations.map((ann) => {
          const extras: string[] = [];
          if (ann.timecodeLabel) extras.push(`⏱ ${ann.timecodeLabel}`);
          if (ann.tag) extras.push(`标签:${ann.tag}`);
          if (ann.decisionChoice) {
            extras.push(`决策:${ann.decisionChoice.optionLabel} (${ann.decisionChoice.optionId})`);
          }
          const extraStr = extras.length > 0 ? `, ${extras.join(", ")}` : "";
          return `#${ann.number} [${ann.id}] (${ann.status}, v${ann.version}, ${ann.target.kind}: ${ann.target.label}${extraStr}): ${ann.comment}`;
        });
        return {
          text: `画布「${result.cardTitle}」(v${result.latestVersion}) 批注：\n${summaryLines.join("\n")}`,
          structuredContent: payload,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { text: `读取批注失败：${message}`, isError: true };
      }
    },
  });

  const exportFolioTool = defineAgentTool({
    name: "canvas_export_folio_attachment",
    title: "将画布草稿入库为 Folio 附件",
    description:
      "将当前绑定 Folio 任务的画布草稿单向上传为该任务的 Folio 附件（默认导出自包含 HTML 草稿并自动内联 <= 2 MiB 的托管图片；传入 assetId 则仅导出单个托管栅格图像，上限 8 MiB）。服务端强制绑定当前任务，不向项目 Git 仓库写入临时文件，不调用任何 Folio 审批或推进接口。",
    input: z.object({
      cardId: cardIdSchema.describe("画布编号，例如 crd_..."),
      version: z.number().int().positive().optional().describe("要导出的画布版本号；省略则导出最新版本"),
      assetId: assetIdSchema.optional().describe("可选：只导出卡片内的单个托管图像资产（ast_...）；省略则导出自包含 HTML 草稿"),
      filename: z.string().trim().min(1).max(160).optional().describe("可选：附件文件名（将被清洗，禁止路径穿越）"),
    }),
    async execute(input, context) {
      const workspaceId = resolveAgentWorkspaceId(context);
      try {
        const result = await exportCanvasCardToFolio({
          store: deps.store,
          workspaceId,
          cardId: input.cardId,
          version: input.version,
          assetId: input.assetId,
          filename: input.filename,
          callerAgentId: context.agent.id,
          folioRegistry: deps.folioRegistry,
          paseo: context.paseo as AgentLabelReader,
          env: deps.env,
          home: deps.home,
          readConfigFile: deps.readConfigFile,
          fetchImpl: deps.fetchImpl,
          timeoutMs: deps.timeoutMs,
        });
        const inlineNote =
          result.kind === "html" && result.inlinedAssetCount && result.inlinedAssetCount > 0
            ? `（已内联 ${result.inlinedAssetCount} 张托管图片）`
            : "";
        return {
          text: `已将画布草稿入库为 Folio 附件：${result.filename}（${result.attachmentId}，任务 ${result.taskId}）${inlineNote}。`,
          structuredContent: {
            cardId: input.cardId,
            ...result,
          },
        };
      } catch (error) {
        const rawMessage = error instanceof Error ? error.message : String(error);
        const safeMessage = redactFolioSecrets(rawMessage);
        return { text: `入库 Folio 附件失败：${safeMessage}`, isError: true };
      }
    },
  });

  return [createTool, createReviewTool, readTool, patchTool, getAnnotationsTool, exportFolioTool];
}
