import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  canvasHandoffAbandonRpc, canvasHandoffCandidatesRpc, canvasHandoffGetRpc, canvasHandoffPreflightRpc,
  canvasHandoffReconcileRpc, canvasHandoffRetryUploadsRpc, canvasHandoffStartRpc, canvasHandoffSubmitRpc,
  canvasHandoffSelectionSchema, type CanvasHandoffCardEvaluation, type CanvasHandoffFileKind,
  type CanvasHandoffOperation, type CanvasHandoffProblem, type CanvasHandoffSelection, type CanvasHandoffSourceRef,
} from "../shared/handoff.js";
import { CANVAS_CARD_TIMELINE_KIND, canvasTimelineCardDataSchema } from "../shared/canvas/contract.js";
import { composeTaskDescription } from "../shared/source.js";
import { buildFolioTaskUrl } from "../shared/url.js";
import { CanvasSnapshotError, freezeCanvasSelection, MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_ITEMS, type CanvasAssetAlternative, type CanvasSnapshotItemManifest, type CanvasSnapshotStore, type FrozenCanvasSelection } from "./canvas-snapshot.js";
import { isFolioStageSession } from "./canvas/agent-tools.js";
import { refreshCanvasOwner, type CanvasService } from "./canvas/contribute.js";
import { readHostIdentity } from "./host.js";
import { resolveCanvasHandoffAccess, type HandoffAccessSettings } from "./handoff-access.js";
import { createHandoffExecutor, type HandoffActionResult, type HandoffReceipt } from "./handoff-executor.js";
import { createHandoffJournalStore, type HandoffSource, validateOperationId } from "./handoff-journal.js";
import { pinSiteIdentity, verifySiteIdentity, type HandoffPinnedSite } from "./handoff-transport.js";
import { appendTaskCard } from "./timeline.js";
import type { WakeService } from "./wake-service.js";

type Paseo = PluginHandlerContext["paseo"];
type Scope = { paseo: Paseo; frozen?: FrozenCanvasSelection; expectedGeneration?: number; storageGeneration?: string };
const ready = <T>(operation: T) => ({ state: "ready" as const, operation });
const problem = <S extends CanvasHandoffProblem["state"]>(state: S, message: string) => ({ state, message });
const wrongSource = () => problem("source_invalid", "无法核实当前画布的原会话；可以不带画稿建单。");
const originalChanged = () => problem("snapshot_changed", "确认的版本、批注或图片已变化，请重新预检。未创建任务。");
const storageChanged = () => problem("storage_changed", "本机画布存储已切换或已停用；未发送。请重新预检确认。");
const handoffKind = (kind: CanvasSnapshotItemManifest["kind"]): CanvasHandoffFileKind =>
  kind === "image" ? "original_image" : kind === "annotations" ? "notes" : "html";
const fileKind = (mime: string): CanvasHandoffFileKind => mime === "text/html" ? "html" : mime === "text/plain" ? "notes" : "original_image";
const selection = (s: CanvasHandoffSelection) => ({ cardId: s.cardId, version: s.version,
  ...(s.originalAssetIds.length ? { assetIds: s.originalAssetIds } : {}), includeAnnotations: s.includeNotes });

function dedicatedFilename(file: CanvasSnapshotItemManifest, position: number, nonce: string): string {
  const extension = file.filename.slice(file.filename.lastIndexOf("."));
  const label = file.kind === "annotations" ? "annotations" : file.kind === "image" ? "original" : "draft";
  return `canvas-${file.cardId}-v${file.version}-${label}-${nonce}-${position + 1}${extension}`;
}

async function verifyOriginalMode(store: CanvasSnapshotStore, ref: CanvasHandoffSourceRef, picks: CanvasHandoffSelection[]) {
  const alternatives = new Map<string, CanvasAssetAlternative[]>();
  for (const pick of picks) {
    if (!pick.originalAssetIds.length) continue;
    try {
      await freezeCanvasSelection({ store, ...ref, selections: [{ cardId: pick.cardId, version: pick.version, includeAnnotations: false }] });
    } catch (error) {
      if (error instanceof CanvasSnapshotError && error.code === "too_large" &&
        error.alternatives && pick.originalAssetIds.every((id) => error.alternatives?.some((asset) => asset.assetId === id))) {
        alternatives.set(pick.cardId, error.alternatives);
        continue;
      }
      throw error;
    }
    throw new CanvasSnapshotError("invalid_input", "只有超出 HTML 上限后才可改交所选版的原图。", undefined, pick.cardId, pick.version);
  }
  return alternatives;
}
const scalar = (v: unknown): string | undefined => typeof v === "string" && v ? v : undefined;
const keyFor = (source: HandoffSource, generation: number, digest: string, storageGeneration: string) =>
  JSON.stringify([source.hostId, source.workspaceId, source.agentId, generation, digest, storageGeneration]);

async function proveSource(paseo: Paseo, ref: CanvasHandoffSourceRef): Promise<HandoffSource | null> {
  try {
    const snapshot = await refreshCanvasOwner(paseo, ref.workspaceId, ref.agentId);
    if (!snapshot || isFolioStageSession({ labels: snapshot.agent.labels ?? {} })) return null;
    return {
      hostId: snapshot.hostId, workspaceId: snapshot.workspace.id, agentId: snapshot.agent.id,
      hostLabel: snapshot.hostLabel ?? "", agentTitle: snapshot.agent.title ?? "",
      workspaceName: snapshot.workspace.name, workspaceDirectory: snapshot.workspace.workspaceDirectory ?? "",
      workspaceBranch: snapshot.workspace.branch ?? "",
    };
  } catch {
    return null;
  }
}

function asOperation(receipt: HandoffReceipt, blocked?: CanvasHandoffOperation["blocked"]): CanvasHandoffOperation {
  const { source, create, site, start } = receipt;
  const selected = canvasHandoffSelectionSchema.array().safeParse(receipt.selections);
  const selections = selected.success ? selected.data : [];
  const willStart = start.intent.mode === "default" || start.intent.mode === "explicit";
  const startState = start.state === "started" ? "started" : start.state === "started_observed" ? "observed" :
    start.state === "start_failed" ? "failed" : start.state === "start_forbidden" ? "forbidden" :
      start.state === "start_unknown" ? "unknown" : start.state === "starting" ? "starting" : willStart ? "waiting" : "not_requested";
  const url = create.taskId ? buildFolioTaskUrl(site.displayUrl ?? site.apiUrl, create.taskId) : null;
  const wakeRequested = source.wakeRequested === true;
  return {
    handoffId: receipt.handoffId, clientSubmissionId: receipt.operationId,
    source: { workspaceId: source.workspaceId, agentId: source.agentId, workspaceName: scalar(source.workspaceName), agentTitle: scalar(source.agentTitle) },
    site: { displayUrl: site.displayUrl ?? site.apiUrl, apiUrl: site.apiUrl, siteId: site.siteId, projectId: scalar(source.projectId) },
    title: scalar(source.title) ?? "画布交接", taskId: create.taskId ?? undefined, taskUrl: url?.ok ? url.url : undefined,
    closed: receipt.closedAt !== null,
    createState: create.state === "created" ? "created" : create.state === "creating" ? "creating" : "create_unknown",
    createMessage: create.failure?.message,
    files: receipt.items.map((item) => {
      const picked = selections.find((s) => item.filename.startsWith(`canvas-${s.cardId}-v${s.version}-`));
      if (!picked) throw new Error("交接日志附件缺少原画布版本。");
      return { ...item, kind: fileKind(item.mimeType), cardId: picked.cardId, version: picked.version,
        status: item.status === "uploading" ? "unknown" : item.status, message: item.failure?.message };
    }),
    willStart, startState,
    startMessage: start.state === "started_observed" ? "从原单观察到流程已绑定或运行；未收到启动回执。" : start.failure?.message,
    wakeRequested, wakeState: !wakeRequested ? "not_requested" : !create.notice ? "unknown" : create.notice.wakeRegistered ? "registered" : "failed",
    wakeMessage: create.notice?.wakeMessage,
    timelineMessage: create.notice ? create.notice.timelineMessage || "已写入来源对话。" : create.taskId ? "时间线回执待核对。" : undefined,
    blocked, createdAt: receipt.createdAt, updatedAt: receipt.updatedAt,
  };
}

function actionResult(result: HandoffActionResult) {
  const receipt = result.handoff;
  const recoverable = receipt && receipt.create.state !== "create_failed" && !receipt.expired;
  if (result.ok && recoverable) return ready(asOperation(receipt));
  if (result.ok) return problem("invalid_input", receipt?.create.failure?.message ?? "该交接已经结束。");
  const issue = problem(result.code === "site_or_auth_changed" ? "site_changed" : result.code === "snapshot_changed" ||
    result.code === "snapshot_drifted" ? "snapshot_changed" : result.code === "storage_changed" ? "storage_changed" :
      result.code === "unauthorized" ? "unauthorized" :
      result.code === "forbidden" ? "forbidden" :
      ["invalid_input", "invalid_state", "operation_conflict", "operation_expired", "not_found", "not_ready", "unknown_items"].includes(result.code)
        ? "invalid_input" : "unavailable", result.message);
  if (!recoverable) return issue;
  const reason = issue.state === "site_changed" ? "site_changed" :
    issue.state === "unauthorized" || issue.state === "forbidden" ? "auth_revoked" : null;
  return { ...issue, operation: asOperation(receipt, reason ? { reason, message: issue.message } : undefined) };
}

export function registerCanvasHandoff(server: PluginServerContext, canvas: CanvasService, deps: {
  readAccessSettings(): Promise<HandoffAccessSettings | null>;
  wakeService: Pick<WakeService, "registerWatch">;
}) {
  const scope = new AsyncLocalStorage<Scope>();
  const confirmations = new Map<string, { key: string; site: HandoffPinnedSite; storageGeneration: string; expiresAt: number }>();
  const submissions = new Set<string>();
  const journal = createHandoffJournalStore({ dir: join(process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo"), "folio-data", "canvas-handoff") });
  const loadAccess = async () => {
    const current = await deps.readAccessSettings();
    if (!current) return { ok: false as const, code: "unavailable", message: "无法读取 Folio 站点设置。" };
    const expected = scope.getStore()?.expectedGeneration;
    return expected !== undefined && current.authGeneration !== expected
      ? { ok: false as const, code: "site_changed", message: "站点设置已变；请重新预检。" }
      : resolveCanvasHandoffAccess(current);
  };
  const executor = createHandoffExecutor({
    journal,
    maxFiles: MAX_SNAPSHOT_ITEMS,
    maxTextBytes: MAX_SNAPSHOT_BYTES,
    resolveAuth: loadAccess,
    isStorageCurrent: (generation) => canvas.isCurrent(generation),
    async validateSource(raw) {
      const source = raw as HandoffSource;
      const local = scope.getStore();
      const verified = local && source && await proveSource(local.paseo, source);
      if (!verified || verified.hostId !== source.hostId) return { ok: false, message: wrongSource().message };
      return { ok: true, source };
    },
    async reconstructSnapshot({ source, selections, storageGeneration: requestedGeneration }) {
      const local = scope.getStore();
      const parsed = canvasHandoffSelectionSchema.array().safeParse(selections);
      const nonce = scalar(source.fileNonce);
      if (!local || !parsed.success || !nonce || !/^[0-9a-f-]{36}$/.test(nonce)) return { ok: false, message: "缺少原选版或回执文件身份。" };
      const generation = local.storageGeneration;
      if (!generation || (requestedGeneration !== undefined && requestedGeneration !== generation) || !canvas.isCurrent(generation)) {
        return { ok: false, code: "storage_changed", message: "本机画布存储已切换或已停用；未读取画稿。" };
      }
      try {
        const verified = await proveSource(local.paseo, source);
        if (!verified || verified.hostId !== source.hostId) return { ok: false, message: wrongSource().message };
        if (!canvas.isCurrent(generation)) {
          return { ok: false, code: "storage_changed", message: "本机画布存储已切换或已停用；未读取画稿。" };
        }
        const batch = await canvas.withStore(local.paseo, generation, async (store) => {
          if (!canvas.isCurrent(generation)) throw new Error("storage_changed");
          return local.frozen ?? freezeCanvasSelection({
            store, workspaceId: source.workspaceId, agentId: source.agentId, selections: parsed.data.map(selection),
          });
        });
        if (!canvas.isCurrent(generation)) {
          return { ok: false, code: "storage_changed", message: "本机画布存储已切换或已停用；未读取画稿。" };
        }
        return { ok: true, files: batch.manifests.map((manifest, index) => ({
          filename: dedicatedFilename(manifest, index, nonce), mimeType: manifest.mimeType, bytes: batch.bytes[index]!,
        })) };
      } catch {
        if (!canvas.isCurrent(generation)) {
          return { ok: false, code: "storage_changed", message: "本机画布存储已切换或已停用；未读取画稿。" };
        }
        return { ok: false, message: "画布已变更或无法安全读取；未重新上传。" };
      }
    },
    async onCreated(info) {
      const local = scope.getStore();
      if (!local) return;
      const { source, taskId, site } = info;
      const title = scalar(source.title) ?? "画布交接";
      const folioUrl = site.displayUrl ?? site.apiUrl;
      const projectName = scalar(source.projectId) ?? "";
      const wake = source.wakeRequested === true ? await deps.wakeService.registerWatch({
        taskId, title, projectName, sourceAgentId: source.agentId, hostId: source.hostId, workspaceId: source.workspaceId,
        siteUrl: folioUrl, healthUrl: site.apiUrl, wakeOnComplete: true, paseo: local.paseo,
      }).catch(() => ({ registered: false, note: "完成提醒登记失败。" })) : { registered: false, note: "未请求完成提醒。" };
      const willStart = info.startIntent.mode === "default" || info.startIntent.mode === "explicit";
      const timelineMessage = await appendTaskCard((item) => local.paseo.agents.ref(source.agentId).timeline.append(item), {
        taskId, title, projectName, folioUrl, started: false, autoStart: willStart,
        startError: "", ...(willStart ? { startDeferredForAttachments: true } : {}),
        wakeEnabled: wake.registered, wakeNote: wake.note,
      });
      return { wakeRegistered: wake.registered, wakeMessage: wake.note.slice(0, 500), timelineMessage };
    },
  });

  server.handle(canvasHandoffCandidatesRpc, async (input, { paseo }) => {
    const { storageGeneration, ...ref } = input;
    if (!canvas.isCurrent(storageGeneration)) return storageChanged();
    const source = await proveSource(paseo, ref);
    if (!source) return wrongSource();
    try {
      if (!canvas.isCurrent(storageGeneration)) return storageChanged();
      // Use only the chosen conversation's projected card references, not the workspace's other conversations.
      const cardIds = new Set<string>();
      const timeline = paseo.agents.ref(ref.agentId).timeline;
      let cursor: { epoch: string; seq: number } | undefined;
      for (let page = 0; page < 8 && cardIds.size < 64; page += 1) {
        const found = await timeline.refetch({ direction: cursor ? "before" : "tail", cursor, limit: 80, projection: "projected" });
        if (cursor && (found.epoch !== cursor.epoch || found.reset || found.staleCursor || found.gap)) break;
        for (const entry of found.entries) {
          const item = entry.item;
          if (item.type !== "plugin" || item.kind !== CANVAS_CARD_TIMELINE_KIND || (item.pluginId !== "canvas" && item.pluginId !== "folio")) continue;
          const parsed = canvasTimelineCardDataSchema.safeParse(item.data);
          if (parsed.success && parsed.data.workspaceId === ref.workspaceId) cardIds.add(parsed.data.cardId);
          if (cardIds.size === 64) break;
        }
        if (!found.hasOlder || !found.startCursor || (cursor && found.startCursor.seq >= cursor.seq)) break;
        cursor = found.startCursor;
      }
      const cards = await canvas.withStore(paseo, storageGeneration, async (store) => {
        if (!canvas.isCurrent(storageGeneration)) throw new Error("storage_changed");
        const out = [];
        for (const cardId of cardIds) {
          const card = await store.readCardMeta({ ...ref, cardId });
          if (!card.ok || card.value.agentId !== ref.agentId || card.value.folioTaskId) continue;
          const meta = card.value;
          const openByVersion = new Map<number, number>();
          for (const note of meta.annotations) if (note.status === "open") openByVersion.set(note.version, (openByVersion.get(note.version) ?? 0) + 1);
          out.push({ cardId, title: meta.title, latestVersion: meta.latestVersion,
            openAnnotationCount: openByVersion.get(meta.latestVersion) ?? 0,
            versions: meta.versions.map((v) => ({ ...v, imageCount: meta.assets?.length ?? 0, openAnnotationCount: openByVersion.get(v.version) ?? 0 })),
          });
        }
        return out;
      });
      if (!canvas.isCurrent(storageGeneration)) return storageChanged();
      return { state: "ready" as const, source: { ...ref, workspaceName: scalar(source.workspaceName), agentTitle: scalar(source.agentTitle) }, cards };
    } catch {
      if (!canvas.isCurrent(storageGeneration)) return storageChanged();
      return problem("unavailable", "当前会话的画布清单不可用。");
    }
  });

  server.handle(canvasHandoffPreflightRpc, async (input, { paseo }) => {
    const ref = { workspaceId: input.workspaceId, agentId: input.agentId };
    const storageGeneration = input.storageGeneration;
    if (!canvas.isCurrent(storageGeneration)) return storageChanged();
    const source = await proveSource(paseo, ref);
    if (!source) return wrongSource();
    try {
      if (!canvas.isCurrent(storageGeneration)) return storageChanged();
      const { snapshot, cards } = await canvas.withStore(paseo, storageGeneration, async (store) => {
        if (!canvas.isCurrent(storageGeneration)) throw new Error("storage_changed");
        const originalOptions = new Map<string, CanvasAssetAlternative[]>();
        const read = async (picks: CanvasHandoffSelection[]) => {
          for (const [id, options] of await verifyOriginalMode(store, ref, picks)) originalOptions.set(id, options);
          return freezeCanvasSelection({ store, ...ref, selections: picks.map(selection) });
        };
        const snapshot = await read(input.selections).catch((error: unknown) => error);
        if (!(snapshot instanceof CanvasSnapshotError) && (!snapshot || typeof snapshot !== "object" || !("manifests" in snapshot))) throw new Error("无法读取预检。");
        const batch = snapshot instanceof CanvasSnapshotError ? null : snapshot as FrozenCanvasSelection;
        const cards: CanvasHandoffCardEvaluation[] = [];
        for (const pick of input.selections) {
          const card = await store.readCardMeta({ ...ref, cardId: pick.cardId });
          if (card.ok && (card.value.agentId !== ref.agentId || card.value.folioTaskId)) throw new Error("来源不一致");
          const meta = card.ok ? card.value : null;
          const row = { cardId: pick.cardId, version: pick.version, title: meta?.title ?? "画布",
            openNoteCount: meta?.annotations.filter((note) => note.status === "open" && note.version === pick.version).length ?? 0 };
          const status = batch ?? await read([pick]).catch((error: unknown) => error);
          if (status instanceof CanvasSnapshotError) {
            cards.push({ ...row, state: status.code === "too_large" ? "over_limit" : "broken", message: status.message,
              originalImages: status.alternatives?.map((asset) => ({ ...asset, eligible: true })) ?? [] });
          } else {
            const files = (status as FrozenCanvasSelection).manifests.filter((file) => file.cardId === pick.cardId);
            const html = files.find((file) => file.kind === "html");
            cards.push({ ...row, state: "ready", htmlByteLength: html?.byteLength,
              imageCount: html?.inlinedAssetIds?.length ?? files.filter((file) => file.kind === "image").length,
              originalImages: (originalOptions.get(pick.cardId) ?? []).map((asset) => ({ ...asset, eligible: true })) });
          }
        }
        if (!batch && cards.every((card) => card.state === "ready")) throw snapshot;
        return { snapshot: batch, cards };
      });
      if (!canvas.isCurrent(storageGeneration)) return storageChanged();
      let snapshotDigest = "";
      let confirmationId: string | undefined;
      if (snapshot) {
        const access = await loadAccess();
        if (!access.ok) return problem(access.code === "missing_token" ? "missing_token" : access.code === "site_changed" ? "site_changed" : "unavailable", access.message);
        const verified = await verifySiteIdentity(access);
        if (!verified.ok) return problem(verified.status === 401 ? "unauthorized" : verified.status === 403 ? "forbidden" : "unavailable", verified.message);
        if (!canvas.isCurrent(storageGeneration)) return storageChanged();
        snapshotDigest = snapshot.snapshotDigest;
        if (confirmations.size >= 64) confirmations.delete(confirmations.keys().next().value!);
        confirmationId = randomUUID();
        confirmations.set(confirmationId, {
          key: keyFor(source, input.preflightGeneration, snapshotDigest, storageGeneration),
          site: pinSiteIdentity(verified.identity, access.displayUrl), storageGeneration, expiresAt: Date.now() + 10 * 60_000,
        });
      }
      return { state: "ready" as const, source: ref, preflightGeneration: input.preflightGeneration,
        cards, snapshotDigest, confirmationId, files: snapshot?.manifests.map((file, index) => ({
          ...file, filename: dedicatedFilename(file, index, confirmationId!), kind: handoffKind(file.kind),
        })) ?? [] };
    } catch (error) {
      if (!canvas.isCurrent(storageGeneration)) return storageChanged();
      return problem("invalid_input", error instanceof CanvasSnapshotError ? error.message : "未能安全预检选定版本。");
    }
  });

  server.handle(canvasHandoffSubmitRpc, async (input, { paseo }) => {
    const operationId = input.clientSubmissionId;
    const storageGeneration = input.storageGeneration;
    if (!validateOperationId(operationId) || input.createInput.attachSession || !input.createInput.projectId) {
      return problem("invalid_input", "带画布建单必须指定项目，且不能同时关联已有会话。");
    }
    if (!canvas.isCurrent(storageGeneration)) return storageChanged();
    // Never return another invocation's partially written receipt or skip checking its plan.
    if (submissions.has(operationId)) {
      return problem("pending_check", "该次提交仍在处理；请核对原交接编号，不要重发。");
    }
    if (submissions.size >= 4) return problem("unavailable", "有其他交接正在处理。未发送。");
    submissions.add(operationId);
    try {
      const source = await proveSource(paseo, input.source);
      if (!source) return wrongSource();
      if (!canvas.isCurrent(storageGeneration)) return storageChanged();
      // The validated RPC already carries the preflight digest. Pin its exact confirmed intent
      // separately from the executor's digest of the final, dedicated filenames and bytes.
      const submitDigest = createHash("sha256").update(JSON.stringify(input)).digest("hex");
      const existing = await executor.findSubmission(operationId, source.hostId, submitDigest);
      if (existing) return actionResult(existing);
      const key = keyFor(source, input.preflightGeneration, input.expectedSnapshotDigest, storageGeneration);
      const confirmed = confirmations.get(input.confirmationId);
      if (!confirmed || confirmed.expiresAt <= Date.now()) return originalChanged();
      if (confirmed.storageGeneration !== storageGeneration) return storageChanged();
      if (confirmed.key !== key) return originalChanged();
      if (confirmed.site.apiUrl !== input.expectedApiUrl || confirmed.site.displayUrl !== input.expectedSiteUrl) {
        return problem("site_changed", "目标站点已变更。未创建任务。");
      }
      confirmations.delete(input.confirmationId);
      if (!canvas.isCurrent(storageGeneration)) return storageChanged();
      const frozen = await canvas.withStore(paseo, storageGeneration, async (store) => {
        if (!canvas.isCurrent(storageGeneration)) throw new Error("storage_changed");
        await verifyOriginalMode(store, input.source, input.selections);
        return freezeCanvasSelection({ store, ...input.source, selections: input.selections.map(selection) });
      });
      if (!canvas.isCurrent(storageGeneration)) return storageChanged();
      if (input.expectedSnapshotDigest !== frozen.snapshotDigest) return originalChanged();
      const { wakeOnComplete, attachSession: _attach, ...create } = input.createInput;
      const description = composeTaskDescription(create.description, {
        ...input.source, hostId: source.hostId, hostLabel: scalar(source.hostLabel), agentTitle: scalar(source.agentTitle),
        workspaceName: scalar(source.workspaceName), workspaceDirectory: scalar(source.workspaceDirectory), workspaceBranch: scalar(source.workspaceBranch),
      });
      const selections = input.selections;
      const expectedGeneration = Number(confirmed.site.authGeneration);
      return await scope.run({ paseo, frozen, expectedGeneration, storageGeneration }, async () => {
        const prepared = await executor.prepareHandoff({ operationId,
          create: { ...create, projectId: input.createInput.projectId!, description },
          source: { ...source, title: create.title, projectId: create.projectId, wakeRequested: wakeOnComplete ?? true,
            fileNonce: input.confirmationId, submitDigest },
          selections,
          storageGeneration,
        });
        if (!prepared.ok) return prepared.code === "storage_changed" ? storageChanged() : problem("invalid_input", prepared.message);
        return actionResult(await executor.confirmHandoff(prepared.prepared, { expectedSite: confirmed.site, storageGeneration }));
      });
    } catch (error) {
      if (!canvas.isCurrent(storageGeneration)) return storageChanged();
      return error instanceof CanvasSnapshotError ? originalChanged() : problem("pending_check", "未收到完整交接回执；请核对原交接编号，不要重发。");
    } finally {
      submissions.delete(operationId);
    }
  });

  const fromHost = async (paseo: Paseo, id: string) => {
    const known = await executor.getHandoff(id);
    const host = await readHostIdentity(paseo);
    return known.handoff?.source.hostId === host.hostId && host.hostId ? known : null;
  };
  server.handle(canvasHandoffGetRpc, async (input, { paseo }) => {
    const known = await fromHost(paseo, input.handoffId ?? input.clientSubmissionId ?? "");
    if (!known?.handoff || known.handoff.expired || known.handoff.create.state === "abandoned")
      return { state: "not_found" as const, message: "未发现可恢复的记录；未知请求不能视为未写入。" };
    if (known.handoff.create.state === "create_failed") return problem("invalid_input", known.handoff.create.failure?.message ?? "建单未受理。");
    return ready(asOperation(known.handoff));
  });
  const runAction = async (paseo: Paseo, id: string, action: (operationId: string) => Promise<HandoffActionResult>) => {
    if (!(await fromHost(paseo, id))) return problem("invalid_input", "此宿主没有该交接编号。");
    return scope.run({ paseo }, async () => actionResult(await action(id)));
  };
  server.handle(canvasHandoffReconcileRpc, (input, ctx) => runAction(ctx.paseo, input.handoffId, executor.reconcileHandoff));
  server.handle(canvasHandoffRetryUploadsRpc, async (input, ctx) => {
    const { handoffId, storageGeneration } = input;
    if (!canvas.isCurrent(storageGeneration)) return storageChanged();
    if (!(await fromHost(ctx.paseo, handoffId))) return problem("invalid_input", "此宿主没有该交接编号。");
    return scope.run({ paseo: ctx.paseo, storageGeneration }, async () =>
      actionResult(await executor.retryUploadsHandoff(handoffId, { storageGeneration })));
  });
  server.handle(canvasHandoffStartRpc, (input, ctx) => runAction(ctx.paseo, input.handoffId, executor.startHandoff));
  server.handle(canvasHandoffAbandonRpc, (input, ctx) => runAction(ctx.paseo, input.handoffId, executor.abandonHandoff));
  return () => confirmations.clear();
}
