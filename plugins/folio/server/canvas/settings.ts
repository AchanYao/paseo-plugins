import { randomUUID } from "node:crypto";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  canvasStorageValidateRpc, folioCanvasStateSub, type CanvasState, type FolioCanvasSettings,
} from "../../shared/canvas-settings.js";
import { checkPrivateDirectory } from "./private-directory.js";
import { hostStoragePlatform, resolveCanvasBaseDir, type ResolvedBaseDir } from "./storage.js";

export type CanvasSettingsRead =
  | { status: "ready"; values: { canvas: FolioCanvasSettings } }
  | { status: "invalid"; error: string }
  | { status: "unavailable" };

const SETTINGS_UNAVAILABLE = "当前无法读取本地画布设置。";
const SETTINGS_INVALID = "本地画布设置无效；升级时请先在此主机迁移旧设置。";
const STORAGE_INVALID = "无法安全访问此目录；请选择本机专用目录，不能使用链接、非目录或 Git 检出。";
const NO_SETTINGS = { enabled: false, enableAgentTools: false, allowFolioStageAgents: false, storageDir: "" };

export type CanvasAdmission = ResolvedBaseDir & { assertCurrent(): void };

export class CanvasSettingsController {
  private readonly incarnation = randomUUID();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly stateListeners = new Set<(state: CanvasState) => void>();
  private readonly fenceListeners = new Set<() => void>();
  private readonly hostPlatform = hostStoragePlatform();
  private readonly defaultBase: string;
  private generation = 0;
  private stopped = false;
  private signature: string | undefined;
  private current: CanvasState;
  private transition: Promise<void> = Promise.resolve();
  private reading: Promise<void> | undefined;
  private ordinaryToolLease: object | undefined;
  private stageToolLease: object | undefined;
  private configured: FolioCanvasSettings | undefined;

  constructor(private readonly read: () => Promise<CanvasSettingsRead>, private readonly env = process.env) {
    this.defaultBase = this.resolve("").baseDir;
    this.current = this.state("unavailable", NO_SETTINGS, null, SETTINGS_UNAVAILABLE);
  }

  private get epoch() { return `${this.incarnation}:${this.generation}`; }

  private state(state: CanvasState["state"], settings: FolioCanvasSettings, root: ResolvedBaseDir | null,
    storageError: string | null): CanvasState {
    return { ...settings, state, storageRoot: root?.baseDir ?? null, defaultBaseDir: this.defaultBase,
      isCustom: root?.isCustom ?? Boolean(settings.storageDir.trim()), storageError, hostPlatform: this.hostPlatform,
      storageGeneration: this.epoch };
  }

  private resolve(storageDir: string) { return resolveCanvasBaseDir({ savedStorageDir: storageDir, env: this.env }); }

  private publish(state: CanvasState) {
    this.current = state;
    for (const listener of this.stateListeners) listener(state);
  }

  private fence(state: CanvasState["state"], settings: FolioCanvasSettings, error: string | null, invalidSettings = false) {
    ++this.generation;
    // No await between sealing admission and invalidating pre-send listeners.
    const next = this.state(state, settings, null, error);
    if (invalidSettings) next.invalidSettings = true;
    this.publish(next);
    for (const listener of this.fenceListeners) listener();
  }

  apply(read: CanvasSettingsRead): Promise<void> {
    if (this.stopped) return this.transition;
    const values = read.status === "ready" ? read.values.canvas : undefined;
    const signature = values ? JSON.stringify([values.enabled, values.enableAgentTools, values.allowFolioStageAgents, values.storageDir]) : read.status;
    if (this.signature === signature) return this.transition;
    this.signature = signature;
    const sameToolRoot = values?.storageDir === this.configured?.storageDir;
    this.configured = values;
    if (!sameToolRoot || !values?.enabled || !values.enableAgentTools) this.ordinaryToolLease = undefined;
    if (!sameToolRoot || !values?.enabled || !values.enableAgentTools || !values.allowFolioStageAgents) this.stageToolLease = undefined;
    const settings = values ?? NO_SETTINGS;
    if (!values) {
      const invalid = read.status === "invalid";
      this.fence(invalid ? "invalid" : "unavailable", settings, invalid ? SETTINGS_INVALID : SETTINGS_UNAVAILABLE, invalid);
      return this.transition = this.drain();
    }
    this.fence(values.enabled ? "unavailable" : "disabled", settings, null);
    const generation = this.generation;
    return this.transition = this.drain().then(async () => {
      if (this.generation !== generation) return;
      const checked = await this.check(values.storageDir);
      if (this.generation !== generation) return;
      if (checked.error) {
        this.ordinaryToolLease = this.stageToolLease = undefined;
        this.publish(this.state("invalid", settings, null, checked.error));
      } else {
        if (values.enabled && values.enableAgentTools) {
          this.ordinaryToolLease ??= {};
          if (values.allowFolioStageAgents) this.stageToolLease ??= {};
        }
        this.publish(this.state(values.enabled ? "ready" : "disabled", settings, checked.root, null));
      }
    });
  }

  private async check(storageDir: string): Promise<{ root: ResolvedBaseDir; error: null } | { root: null; error: string }> {
    const root = this.resolve(storageDir);
    if (root.error) return { root: null, error: root.error };
    try {
      await checkPrivateDirectory(root.baseDir, false, true);
      return { root, error: null };
    } catch {
      return { root: null, error: STORAGE_INVALID };
    }
  }

  async validate(candidate: string) {
    const { root, error } = await this.check(candidate);
    return { ok: root !== null, normalized: root?.isCustom ? root.baseDir : candidate.trim(),
      resolvedRoot: root?.baseDir ?? null, error, activeBaseDir: this.current.storageRoot,
      isCustom: root?.isCustom ?? Boolean(candidate.trim()), hostPlatform: this.hostPlatform };
  }

  /** Do not overwrite a newer subscription event with a slower disk read. */
  async refresh(): Promise<CanvasState> {
    if (this.stopped) return this.current;
    if (!this.reading) {
      const generation = this.generation;
      this.reading = this.read().catch(() => ({ status: "unavailable" as const })).then(async (read) => {
        if (generation === this.generation) await this.apply(read);
      }).finally(() => { this.reading = undefined; });
    }
    await this.reading;
    await this.transition;
    return this.current;
  }

  snapshot(): CanvasState { return this.current; }

  toolLease(stage: boolean): object | undefined {
    return stage ? this.stageToolLease : this.ordinaryToolLease;
  }

  isCurrent(generation: string): boolean {
    return this.current.state === "ready" && this.current.storageGeneration === generation;
  }

  async withStorage<T>(generation: string, run: (storage: CanvasAdmission) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const assertCurrent = () => {
      if (signal?.aborted || !this.isCurrent(generation)) throw new Error("本地画布设置已变更或不可用。请重开画布后再试。");
    };
    assertCurrent();
    await this.refresh();
    assertCurrent();
    const state = this.current;
    const done = Promise.withResolvers<void>();
    this.inFlight.add(done.promise);
    try {
      const { storageRoot, isCustom } = state;
      try {
        await checkPrivateDirectory(storageRoot!, false, true);
      } catch {
        if (this.isCurrent(generation)) {
          this.ordinaryToolLease = this.stageToolLease = undefined;
          this.fence("invalid", state, STORAGE_INVALID);
        }
        throw new Error(STORAGE_INVALID);
      }
      assertCurrent();
      return await run({ baseDir: storageRoot!, isCustom, assertCurrent });
    } finally {
      this.inFlight.delete(done.promise);
      done.resolve();
    }
  }

  subscribe(listener: (state: CanvasState) => void): () => void {
    this.stateListeners.add(listener);
    return () => { this.stateListeners.delete(listener); };
  }

  onFence(listener: () => void): () => void {
    this.fenceListeners.add(listener);
    return () => { this.fenceListeners.delete(listener); };
  }

  private async drain(): Promise<void> { await Promise.all(this.inFlight); }

  stop(): Promise<void> {
    this.stopped = true;
    this.ordinaryToolLease = this.stageToolLease = undefined;
    this.fence("unavailable", NO_SETTINGS, SETTINGS_UNAVAILABLE);
    return this.drain();
  }
}

export function registerCanvasSettings(server: PluginServerContext, settings: CanvasSettingsController) {
  server.handle(canvasStorageValidateRpc, (input) => settings.validate(input.candidateStorageDir));
  server.handle(folioCanvasStateSub, async (_input, { push, signal }) => {
    let last: CanvasState | undefined;
    const emit = (state: CanvasState) => {
      if (last === state || signal.aborted) return;
      last = state;
      void push(state).catch(() => undefined);
    };
    const unsubscribe = settings.subscribe(emit);
    emit(await settings.refresh());
    return unsubscribe;
  });
}
