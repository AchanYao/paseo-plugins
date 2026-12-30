import { createHash } from "node:crypto";
import { z } from "zod";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { normalizeFolioUrl } from "../../shared/url.js";
import { boundedFetch, decodeJsonBytes, uploadAttachmentHttp } from "../handoff-transport.js";
import { stageRunIdSchema, stageTaskIdSchema, type CanvasStageReceipt } from "../../shared/canvas/contract.js";

const stageIdSchema = z.string().regex(/^tstg_[A-Za-z0-9_-]{1,120}$/);
const openRunStatus = z.enum(["starting", "running", "waiting_human", "waiting_timer", "awaiting_delivery"]);
const contextSchema = z.object({
  task: z.object({ id: stageTaskIdSchema, currentRunId: stageRunIdSchema, currentStageId: stageIdSchema }),
  currentRun: z.object({ id: stageRunIdSchema, taskStageId: stageIdSchema, kind: z.literal("agent"), status: openRunStatus }),
  currentStage: z.object({ id: stageIdSchema, kind: z.literal("agent") }),
  rules: z.object({ folioMcpInjected: z.boolean() }),
});
const runResponse = z.object({ run: z.object({
  id: stageRunIdSchema,
  taskId: stageTaskIdSchema,
  taskStageId: stageIdSchema,
  kind: z.literal("agent"),
  status: openRunStatus,
  paseoAgentId: z.string(),
}) });
const routeError = z.object({ error: z.object({ code: z.string() }) });
export const STAGE_EXPORT_BUDGET_MS = 26_000;
const POST_MS = 20_000;
const RECEIPT_LIMIT = 16 * 1024;
const MAX_OPERATIONS = 256;

interface Binding {
  agentId: string;
  workspaceId: string;
  hostId: string;
  taskId: string;
  initialRunId: string;
  storageGeneration: string;
  storageRoot: string;
  base: string;
  token: string;
  revision: number;
  active: AbortController;
}

interface StagePayload {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
}

type StageRequest = Pick<Binding, "agentId" | "workspaceId" | "hostId" | "taskId" | "storageGeneration"> & {
  cardId: string;
  version: number;
  expectedRunId: string;
  assetId?: string;
  signal?: AbortSignal;
  deadline?: number;
  bindingRevision: number;
  prepare(): Promise<StagePayload>;
  /** Fresh app-side proof; executed before the last remote currentness check. */
  checkOwner(): Promise<boolean>;
  /** Synchronous lifecycle/authorization guard after the final check. */
  isStillAuthorized(): boolean;
};

const refused = (message: string, currentRunId?: string): CanvasStageReceipt => ({
  state: "rejected", message, ...(currentRunId ? { currentRunId } : {}),
});

export class StageCanvasExports {
  private readonly bindings = new Map<string, Binding>();
  private readonly operations = new Map<string, { result: Promise<CanvasStageReceipt>; uploaded: boolean }>();
  private bindingRevision = 0;

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  get revision(): number { return this.bindingRevision; }

  record(request: PluginSessionOpenRequest, hostId: string, storageGeneration: string, storageRoot: string, allowed: boolean) {
    if (request.purpose !== "interactive" || request.background) return;
    this.close(request.agentId);
    if (!allowed || !hostId || !request.workspaceId || request.workspaceId.startsWith("cwd_")) return;
    const taskId = stageTaskIdSchema.safeParse(request.labels["folio.task_id"]);
    const runId = stageRunIdSchema.safeParse(request.labels["folio.run_id"]);
    const stageId = stageIdSchema.safeParse(request.labels["folio.stage_id"]);
    const base = normalizeFolioUrl(request.env.FOLIO_BASE_URL ?? "", "阶段 Folio 地址");
    const token = request.env.FOLIO_TOKEN?.trim();
    if (!taskId.success || !runId.success || !stageId.success || !base.ok || !token || !/^folio_run_[A-Za-z0-9_-]{1,512}$/.test(token)) return;
    if (request.env.FOLIO_TASK_ID && taskId.data !== request.env.FOLIO_TASK_ID) return;
    const binding = {
      agentId: request.agentId, workspaceId: request.workspaceId, hostId, taskId: taskId.data,
      initialRunId: runId.data, storageGeneration, storageRoot, base: base.url, token, revision: ++this.bindingRevision,
      active: new AbortController(),
    };
    this.bindings.set(request.agentId, binding);
  }

  close(agentId: string) {
    this.bindings.get(agentId)?.active.abort();
    this.bindings.delete(agentId);
  }

  closeWorkspace(workspaceId: string) {
    for (const binding of this.bindings.values()) {
      if (binding.workspaceId === workspaceId) this.close(binding.agentId);
    }
  }

  clear() {
    for (const binding of this.bindings.values()) binding.active.abort();
    this.bindings.clear();
  }

  initialBinding(agentId: string, workspaceId: string, taskId: string) {
    const binding = this.bindings.get(agentId);
    if (!binding || binding.workspaceId !== workspaceId || binding.taskId !== taskId) return { initialRunId: null };
    return { initialRunId: binding.initialRunId, taskUrl: `${binding.base}/tasks/${encodeURIComponent(taskId)}` };
  }

  submit(input: StageRequest): Promise<CanvasStageReceipt> {
    const binding = this.bindings.get(input.agentId);
    if (!binding || binding.revision > input.bindingRevision || binding.taskId !== input.taskId || binding.hostId !== input.hostId ||
      binding.workspaceId !== input.workspaceId || binding.storageGeneration !== input.storageGeneration ||
      !stageRunIdSchema.safeParse(input.expectedRunId).success) {
      return Promise.resolve(refused("缺少原会话的有效阶段绑定，未发送。"));
    }
    // Admission expires with each storage generation. A lost receipt for the same
    // physical source and round must still block a second POST after re-opening.
    const key = JSON.stringify([input.hostId, binding.base, binding.storageRoot, input.agentId, input.taskId, input.expectedRunId, input.cardId, input.version, input.assetId]);
    const existing = this.operations.get(key);
    if (existing) return existing.result;
    if (this.operations.size >= MAX_OPERATIONS) {
      let evicted = false;
      for (const [id, operation] of this.operations) {
        if (operation.uploaded) {
          evicted = this.operations.delete(id);
          break;
        }
      }
      if (!evicted) return Promise.resolve(refused("阶段入库回执已达上限；请先核对原任务。"));
    }
    // Install the shared in-flight entry before invoking either caller's preparation callback.
    const result = Promise.resolve().then(() => this.perform(binding, input)).then((receipt) => {
      if (receipt.state === "rejected") this.operations.delete(key);
      else operation.uploaded = receipt.state === "uploaded";
      return receipt;
    });
    const operation = { result, uploaded: false };
    this.operations.set(key, operation);
    return result;
  }

  private async perform(binding: Binding, input: StageRequest): Promise<CanvasStageReceipt> {
    const controller = new AbortController();
    const signal = controller.signal;
    const deadline = input.deadline ?? performance.now() + STAGE_EXPORT_BUDGET_MS;
    const path = `${binding.base}/api/agent/v1/tasks/${encodeURIComponent(binding.taskId)}`;
    const taskUrl = `${binding.base}/tasks/${encodeURIComponent(binding.taskId)}`;
    let issued = false;
    const unknown = (): CanvasStageReceipt => ({
      state: "unknown", taskId: input.taskId, taskUrl,
      message: "入库结果待核对。请查看原任务附件；不会自动重发，也未提交审批。",
    });
    const canceled = Promise.withResolvers<CanvasStageReceipt>();
    const abort = () => {
      controller.abort();
      canceled.resolve(issued ? unknown() : refused("阶段绑定已失效、操作取消或核对超时；未发送。"));
    };
    const signals = [binding.active.signal, ...(input.signal ? [input.signal] : [])];
    for (const source of signals) {
      if (source.aborted) abort();
      else source.addEventListener("abort", abort, { once: true });
    }
    const timer = setTimeout(abort, Math.max(1, deadline - performance.now()));
    const auth = { Authorization: `Bearer ${binding.token}`, Accept: "application/json" };
    const get = async (suffix: string) => {
      const response = await boundedFetch({
        fetchImpl: this.fetchImpl, url: `${path}${suffix}`, method: "GET", headers: auth,
        maxBytes: 512 * 1024, timeoutMs: Math.max(1, deadline - performance.now()), signal,
      });
      if (!response.ok || response.contentType.split(";")[0]?.trim().toLowerCase() !== "application/json") throw new Error("stage read rejected");
      const decoded = decodeJsonBytes(response.bytes);
      if (!decoded.ok) throw new Error("incomplete JSON");
      if (response.status !== 200) {
        const error = response.status === 404 ? routeError.safeParse(decoded.value) : null;
        if (error?.success && error.data.error.code === "not_found") return null;
        throw new Error("stage read rejected");
      }
      return decoded.value;
    };
    const stillCurrent = () => !signal.aborted && performance.now() < deadline && this.bindings.get(input.agentId) === binding && input.isStillAuthorized();
    const run = async (): Promise<CanvasStageReceipt> => {
      if (!stillCurrent() || !await input.checkOwner()) return refused("画布不属于当前绑定会话，未发送。");
      if (!stillCurrent()) return refused("阶段已失效或请求已取消，未发送。");
      const payload = await input.prepare();
      if (!stillCurrent() || !await input.checkOwner() || !stillCurrent()) return refused("阶段绑定或授权已变，未发送。");
      const digest = createHash("sha256").update(payload.bytes).digest("hex");
      const historical = runResponse.safeParse(await get(`/runs/${encodeURIComponent(input.expectedRunId)}`));
      if (!stillCurrent()) return refused("阶段绑定或授权已变，未发送。");
      const current = contextSchema.safeParse(await get("/context?mode=stage"));
      if (!current.success || current.data.task.id !== binding.taskId) return refused("无法核实阶段当前性，未发送。");
      const { task, currentRun, currentStage, rules } = current.data;
      if (task.currentRunId !== currentRun.id || task.currentStageId !== currentRun.taskStageId || task.currentStageId !== currentStage.id) {
        return refused("阶段当前性证明不一致，未发送。");
      }
      if (currentRun.id !== input.expectedRunId) return refused("所见轮次已变，未发送。请明确核对新轮次。", currentRun.id);
      if (!rules.folioMcpInjected || !historical.success || historical.data.run.id !== input.expectedRunId ||
        historical.data.run.taskId !== binding.taskId || historical.data.run.taskStageId !== currentStage.id ||
        historical.data.run.paseoAgentId !== input.agentId || !stillCurrent()) {
        return refused("阶段授权或原会话证明无效，未发送。");
      }
      const byteLength = payload.bytes.byteLength;
      const response = await uploadAttachmentHttp({
        apiUrl: binding.base, token: binding.token, taskId: input.taskId, signal,
        timeoutMs: Math.min(POST_MS, deadline - performance.now()), maxBytes: RECEIPT_LIMIT,
        item: { ...payload, byteLength, contentSha256: digest },
        fetchImpl: (request, init) => {
          if (!stillCurrent()) throw new Error("stage no longer authorized");
          issued = true;
          return this.fetchImpl(request, init);
        },
      });
      if (!issued) return refused("阶段绑定或授权已变，未发送。");
      if (response.kind !== "uploaded") {
        if (response.kind === "status" && response.authoritative) {
          return refused("原站拒绝入库；未切换身份，也未提交审批。");
        }
        return unknown();
      }
      const parsed = stageRunIdSchema.safeParse(response.stageRunId);
      if (response.stageRunId !== undefined && !parsed.success) return unknown();
      return { state: "uploaded", taskId: input.taskId, taskUrl, attachmentId: response.attachmentId, filename: payload.filename,
        mimeType: payload.mimeType, byteLength, stageRunId: parsed.success ? parsed.data : null, expectedRunId: input.expectedRunId };
    };
    try {
      return await Promise.race([canceled.promise, run()]);
    } catch {
      return issued ? unknown() : refused("未发送：无法读取完整画稿或核对原站当前轮次。未切换地址或凭据。");
    } finally {
      clearTimeout(timer);
      for (const source of signals) source.removeEventListener("abort", abort);
    }
  }
}
