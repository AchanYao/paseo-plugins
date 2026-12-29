import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const CANVAS_HANDOFF_PROTOCOL_VERSION = 1 as const;
export const CANVAS_HANDOFF_KIND = "legacy-canvas-handoff" as const;
export const CANVAS_CHALLENGE_KIND = "canvas-takeover-challenge" as const;
export const CANVAS_LEASE_KIND = "canvas-writer-lease" as const;
export const CANVAS_TAKEOVER_DIR = ".migration" as const;
export const CANVAS_RUNTIME_DIR = ".runtime" as const;
export const CANVAS_HANDOFF_FILE = "legacy-canvas-handoff.v1.json" as const;
export const CANVAS_TAKEOVER_CHALLENGE_FILE = "canvas-takeover.challenge.v1.json" as const;
export const CANVAS_WRITER_LEASE_FILE = "canvas-writer.lease.v1.json" as const;
export const CANVAS_ROOT_OWNER_FILE = "canvas-root-owner.v1.json" as const;
export const CANVAS_ROOT_OWNER_KIND = "folio-canvas-root-owner" as const;
export const CANVAS_OPERATOR_CHECK_COMMAND = "paseo plugin ls canvas" as const;
export const CANVAS_HANDOFF_MAX_BYTES = 16 * 1024;
export const CANVAS_CHALLENGE_MAX_BYTES = 16 * 1024;
export const CANVAS_LEASE_MAX_BYTES = 8 * 1024;
export const CANVAS_ROOT_OWNER_MAX_BYTES = 8 * 1024;
export const CANVAS_CHALLENGE_ID_REGEX = /^[A-Za-z0-9_-]{16,80}$/;

const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_ROOT_ONLY_RE = /^[A-Za-z]:[\\/]+$/;
const POSIX_ROOT_ONLY_RE = /^\/+$/;
const UNC_PATH_RE = /^(?:\\\\|\/\/)/;
const TRAVERSAL_SEGMENT_RE = /(^|[\\/])\.\.([\\/]|$)/;

export type CanvasStoragePlatform = "posix" | "win32" | "any";

export type CanvasStorageDirValidation =
  | { ok: true; normalized: string; isCustom: boolean }
  | { ok: false; message: string };

/**
 * Validates a persisted or candidate canvas storage root. Empty means the default
 * `${PASEO_HOME}/canvas-data` root; custom values must be a dedicated absolute path
 * (no UNC, no drive/fs root, no traversal segments, no NUL, matching host platform).
 */
export function validateCanvasStorageDir(
  raw: string,
  platform: CanvasStoragePlatform = "any",
): CanvasStorageDirValidation {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, normalized: "", isCustom: false };
  if (trimmed.includes("\0")) {
    return { ok: false, message: "存储目录不能包含空字符。" };
  }
  if (UNC_PATH_RE.test(trimmed)) {
    return { ok: false, message: "不支持 UNC 网络路径作为画布存储目录，请填写本机专用目录。" };
  }
  if (TRAVERSAL_SEGMENT_RE.test(trimmed)) {
    return { ok: false, message: "存储目录不能包含 `..` 路径穿越段，请填写规范化的绝对路径。" };
  }
  const isPosixAbs = trimmed.startsWith("/");
  const isWinAbs = WINDOWS_ABS_RE.test(trimmed);
  if (platform === "posix" && !isPosixAbs) {
    return { ok: false, message: "当前宿主机为 POSIX 系统，自定义存储目录必须是以 `/` 开头的绝对路径。" };
  }
  if (platform === "win32" && !isWinAbs) {
    return { ok: false, message: "当前宿主机为 Windows 系统，自定义存储目录必须是带盘符的绝对路径。" };
  }
  if (platform === "any" && !isPosixAbs && !isWinAbs) {
    return { ok: false, message: "自定义存储目录必须是绝对路径，或留空使用默认目录。" };
  }
  if (POSIX_ROOT_ONLY_RE.test(trimmed) || WINDOWS_ROOT_ONLY_RE.test(trimmed)) {
    return { ok: false, message: "不能将系统根目录设为画布存储目录，请指定专用子目录。" };
  }
  return { ok: true, normalized: trimmed.replace(/[\\/]+$/, ""), isCustom: true };
}

export const canvasHandoffSnapshotSchema = z
  .object({
    protocolVersion: z.literal(CANVAS_HANDOFF_PROTOCOL_VERSION),
    kind: z.literal(CANVAS_HANDOFF_KIND),
    status: z.enum(["ready", "invalid"]),
    writerDisabled: z.literal(true),
    sourceSettingsRevision: z.string().min(1).max(240),
    acknowledgedAt: z.string().min(1).max(80),
    acknowledgedChallengeId: z.string().regex(CANVAS_CHALLENGE_ID_REGEX).nullable(),
    sourcePath: z.string().min(1).max(4096),
    enableAgentTools: z.boolean().nullable(),
    allowFolioStageAgents: z.boolean().nullable(),
    storageDir: z.string().max(4096).nullable(),
    processNonce: z.string().min(8).max(120).optional(),
    error: z.string().min(1).max(500).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.status === "ready") {
      if (typeof value.enableAgentTools !== "boolean") {
        ctx.addIssue({ code: "custom", path: ["enableAgentTools"], message: "ready 交接必须包含布尔开关" });
      }
      if (typeof value.allowFolioStageAgents !== "boolean") {
        ctx.addIssue({ code: "custom", path: ["allowFolioStageAgents"], message: "ready 交接必须包含布尔开关" });
      }
      if (typeof value.storageDir !== "string") {
        ctx.addIssue({ code: "custom", path: ["storageDir"], message: "ready 交接必须包含存储目录" });
      } else {
        const dir = validateCanvasStorageDir(value.storageDir, "any");
        if (!dir.ok) {
          ctx.addIssue({ code: "custom", path: ["storageDir"], message: dir.message });
        }
      }
    } else {
      if (!value.error) {
        ctx.addIssue({ code: "custom", path: ["error"], message: "invalid 交接必须说明原因" });
      }
      if (value.enableAgentTools !== null || value.allowFolioStageAgents !== null || value.storageDir !== null) {
        ctx.addIssue({ code: "custom", message: "invalid 交接不得携带旧设置值" });
      }
    }
  });
export type CanvasHandoffSnapshot = z.infer<typeof canvasHandoffSnapshotSchema>;

export const canvasTakeoverSourceBindingSchema = z.object({
  kind: z.enum(["directory", "managed", "none"]),
  path: z.string().max(4096).nullable(),
});
export type CanvasTakeoverSourceBinding = z.infer<typeof canvasTakeoverSourceBindingSchema>;

export const canvasTakeoverChallengeSchema = z.object({
  protocolVersion: z.literal(CANVAS_HANDOFF_PROTOCOL_VERSION),
  kind: z.literal(CANVAS_CHALLENGE_KIND),
  challengeId: z.string().regex(CANVAS_CHALLENGE_ID_REGEX),
  createdAt: z.string().min(1).max(80),
  sourceBinding: canvasTakeoverSourceBindingSchema,
});
export type CanvasTakeoverChallenge = z.infer<typeof canvasTakeoverChallengeSchema>;

export const canvasWriterLeaseSchema = z.object({
  protocolVersion: z.literal(CANVAS_HANDOFF_PROTOCOL_VERSION),
  kind: z.literal(CANVAS_LEASE_KIND),
  ownerInstanceId: z.string().min(8).max(120),
  writerEpoch: z.string().min(4).max(120),
  pid: z.number().int().positive(),
  hostname: z.string().max(255).optional(),
  storageRoot: z.string().min(1).max(4096),
  rootGeneration: z.string().min(1).max(128),
  settingsRevision: z.string().min(1).max(240),
  settingsGeneration: z.string().min(1).max(128),
  acquiredAt: z.string().min(1).max(80),
});
export type CanvasWriterLease = z.infer<typeof canvasWriterLeaseSchema>;

export const canvasRootOwnerSchema = z
  .object({
    protocolVersion: z.literal(CANVAS_HANDOFF_PROTOCOL_VERSION),
    kind: z.literal(CANVAS_ROOT_OWNER_KIND),
    hostId: z.string().min(1).max(240),
    installId: z.string().min(8).max(128),
    storageRoot: z.string().min(1).max(4096),
    rootGeneration: z.string().min(1).max(128),
    claimedAt: z.string().min(1).max(80),
  })
  .strict();
export type CanvasRootOwner = z.infer<typeof canvasRootOwnerSchema>;

export const folioCanvasModeSchema = z.enum(["unconfigured", "active", "disabled"]);
export type FolioCanvasMode = z.infer<typeof folioCanvasModeSchema>;

/**
 * Sub-schema to embed under `folioSettings.canvas` (version 1 stays unchanged).
 * Booleans are intentionally optional until the user explicitly confirms takeover so
 * an unconfigured upgrade can never default a disabled legacy switch to true.
 */
export const folioCanvasSettingsSchema = z.object({
  mode: folioCanvasModeSchema.default("unconfigured"),
  enableAgentTools: z.boolean().optional(),
  allowFolioStageAgents: z.boolean().optional(),
  storageDir: z.string().default(""),
  takeoverCompletedAt: z.string().optional(),
  takeoverSourceRevision: z.string().optional(),
  takeoverSourceKind: z.enum(["new_install", "directory", "managed"]).optional(),
  takeoverSourcePath: z.string().optional(),
  takeoverChallengeId: z.string().optional(),
  takeoverOperatorChecked: z.boolean().optional(),
  takeoverOperatorConfirmedAbsence: z.boolean().optional(),
});
export type FolioCanvasSettings = z.infer<typeof folioCanvasSettingsSchema>;

export function normalizeFolioCanvasSettings(raw: unknown): FolioCanvasSettings {
  const parsed = folioCanvasSettingsSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  return { mode: "unconfigured", storageDir: "" };
}

export const canvasRuntimeStateNameSchema = z.enum([
  "active",
  "legacy_canvas_active",
  "takeover_confirmation_required",
  "disabled",
]);
export type CanvasRuntimeStateName = z.infer<typeof canvasRuntimeStateNameSchema>;

export const canvasTakeoverReasonSchema = z.enum([
  "none",
  "canvas_disabled",
  "legacy_canvas_active",
  "legacy_canvas_disabled_transition_stale",
  "transition_snapshot_missing",
  "transition_snapshot_invalid",
  "transition_acknowledgement_stale",
  "handoff_settings_invalid",
  "storage_dir_invalid",
  "config_unavailable",
  "writer_lease_conflict",
  "lease_rebind_draining",
  "takeover_unconfirmed",
  "legacy_canvas_data_without_ack",
  "new_install_unverified",
  "folio_settings_unavailable",
]);
export type CanvasTakeoverReason = z.infer<typeof canvasTakeoverReasonSchema>;

export const canvasEffectiveSettingsSchema = z.object({
  enableAgentTools: z.boolean(),
  allowFolioStageAgents: z.boolean(),
  storageDir: z.string(),
  storageRoot: z.string(),
  isCustom: z.boolean(),
  storageError: z.string().nullable(),
});
export type CanvasEffectiveSettings = z.infer<typeof canvasEffectiveSettingsSchema>;

export const canvasHandoffFreshnessSchema = z.enum(["fresh", "stale", "unacknowledged", "invalid"]);
export type CanvasHandoffFreshness = z.infer<typeof canvasHandoffFreshnessSchema>;

export const canvasHandoffPreviewSchema = z.object({
  status: z.enum(["ready", "invalid"]),
  sourceSettingsRevision: z.string(),
  enableAgentTools: z.boolean().nullable(),
  allowFolioStageAgents: z.boolean().nullable(),
  storageDir: z.string().nullable(),
  storageRoot: z.string().nullable(),
  acknowledgedAt: z.string(),
  acknowledgedChallengeId: z.string().nullable(),
  sourcePath: z.string(),
  sourceKind: z.enum(["directory", "managed", "unknown"]),
  pathVerified: z.boolean().nullable(),
  freshness: canvasHandoffFreshnessSchema,
  fresh: z.boolean(),
  error: z.string().nullable(),
});
export type CanvasHandoffPreview = z.infer<typeof canvasHandoffPreviewSchema>;

export const canvasTakeoverCandidateKindSchema = z.enum([
  "new_install",
  "new_install_unverified",
  "directory_upgrade",
  "managed_upgrade",
  "transition_pending_ack",
  "transition_invalid",
  "legacy_active",
  "disabled_slot",
  "takeover_ready",
  "already_active",
  "disabled",
  "existing_legacy_data",
]);
export type CanvasTakeoverCandidateKind = z.infer<typeof canvasTakeoverCandidateKindSchema>;

export const canvasTakeoverCandidateSchema = z.object({
  kind: canvasTakeoverCandidateKindSchema,
  sourceKind: z.enum(["none", "directory", "managed"]),
  pathBinding: z.enum([
    "verified_directory_path",
    "verified_managed_path",
    "unverified_managed_source",
    "not_applicable",
  ]),
  configuredSourcePath: z.string().optional(),
  configEvidence: z.enum(["authoritative", "unavailable"]),
  requiresFreshAcknowledgement: z.boolean(),
  requiresOperatorCheck: z.boolean(),
  operatorCheckCommand: z.string(),
  canConfirm: z.boolean(),
  challengeId: z.string().nullable(),
  handoff: canvasHandoffPreviewSchema.nullable(),
  message: z.string(),
  steps: z.array(z.string().max(300)).max(8),
});
export type CanvasTakeoverCandidate = z.infer<typeof canvasTakeoverCandidateSchema>;

export const canvasConflictPluginSchema = z.object({
  id: z.string(),
  source: z.string(),
  path: z.string().nullable(),
  enabled: z.boolean(),
});
export type CanvasConflictPlugin = z.infer<typeof canvasConflictPluginSchema>;

export const canvasLeaseSummarySchema = z.object({
  ownerInstanceId: z.string(),
  storageRoot: z.string(),
  rootGeneration: z.string(),
  settingsRevision: z.string(),
  acquiredAt: z.string(),
});
export type CanvasLeaseSummary = z.infer<typeof canvasLeaseSummarySchema>;

export const canvasRuntimeStateSchema = z.object({
  state: canvasRuntimeStateNameSchema,
  reason: canvasTakeoverReasonSchema,
  message: z.string(),
  canWrite: z.boolean(),
  canConfirmTakeover: z.boolean(),
  effectiveSettings: canvasEffectiveSettingsSchema,
  conflictPlugins: z.array(canvasConflictPluginSchema),
  handoffPreview: canvasHandoffPreviewSchema.nullable(),
  candidate: canvasTakeoverCandidateSchema.nullable(),
  lease: canvasLeaseSummarySchema.nullable(),
  updatedAt: z.string(),
});
export type CanvasRuntimeState = z.infer<typeof canvasRuntimeStateSchema>;


export interface CanvasTakeoverConfirmations {
  operatorChecked: boolean;
  operatorConfirmedAbsence: boolean;
}

/**
 * Pure builder for the explicit takeover/enable confirmation saved through Folio's host
 * settings. It preserves explicit false switches, validates the storage root, and records
 * the fresh challenge/source binding so later execution checks can bind the writer lease.
 */
export function buildCanvasConfirmationSettings(input: {
  canvas?: FolioCanvasSettings;
  runtime: CanvasRuntimeState;
  draft?: Partial<FolioCanvasSettings>;
  confirmations?: Partial<CanvasTakeoverConfirmations>;
}): { ok: true; settings: FolioCanvasSettings } | { ok: false; message: string } {
  const saved = normalizeFolioCanvasSettings(input.canvas ?? {});
  const candidate = input.runtime.candidate;
  const preview = input.runtime.handoffPreview;
  const draft = input.draft ?? {};
  const isNewInstall = candidate?.kind === "new_install";
  const isUnverifiedNewInstall = candidate?.kind === "new_install_unverified";
  const disabledManualEdit =
    input.runtime.state === "disabled" &&
    (candidate === null || candidate.kind === "disabled");
  const manualActiveEdit =
    input.runtime.state === "active" ||
    disabledManualEdit ||
    (saved.mode === "active" &&
      (input.runtime.reason === "storage_dir_invalid" || input.runtime.reason === "handoff_settings_invalid"));
  if (!manualActiveEdit && (!candidate || !candidate.canConfirm || !input.runtime.canConfirmTakeover)) {
    return {
      ok: false,
      message: candidate?.message || "当前接管候选尚未获得新鲜交接确认，不能启用 Canvas。",
    };
  }
  if (!manualActiveEdit && (isUnverifiedNewInstall
    ? !input.confirmations?.operatorConfirmedAbsence
    : candidate?.requiresOperatorCheck && !input.confirmations?.operatorChecked)) {
    return { ok: false, message: "请先按操作步骤核对原 Canvas 槽位。" };
  }

  // Legacy handoff values are only entry defaults while a takeover is pending; once active
  // (or when editing an ordinary disabled setting) the current saved fields win.
  const fallbackEnableAgentTools = manualActiveEdit
    ? typeof saved.enableAgentTools === "boolean"
      ? saved.enableAgentTools
      : true
    : typeof preview?.enableAgentTools === "boolean"
      ? preview.enableAgentTools
      : typeof saved.enableAgentTools === "boolean"
        ? saved.enableAgentTools
        : true;
  const fallbackAllowFolioStageAgents = manualActiveEdit
    ? typeof saved.allowFolioStageAgents === "boolean"
      ? saved.allowFolioStageAgents
      : true
    : typeof preview?.allowFolioStageAgents === "boolean"
      ? preview.allowFolioStageAgents
      : typeof saved.allowFolioStageAgents === "boolean"
        ? saved.allowFolioStageAgents
        : true;
  const fallbackStorageDir = manualActiveEdit
    ? saved.storageDir
    : typeof preview?.storageDir === "string"
      ? preview.storageDir
      : saved.storageDir;

  const baseFlags = {
    enableAgentTools:
      typeof draft.enableAgentTools === "boolean"
        ? draft.enableAgentTools
        : fallbackEnableAgentTools,
    allowFolioStageAgents:
      typeof draft.allowFolioStageAgents === "boolean"
        ? draft.allowFolioStageAgents
        : fallbackAllowFolioStageAgents,
  };
  const rawStorageDir =
    typeof draft.storageDir === "string"
      ? draft.storageDir
      : fallbackStorageDir;
  const storage = validateCanvasStorageDir(rawStorageDir, "any");
  if (!storage.ok) return { ok: false, message: storage.message };

  if (manualActiveEdit) {
    const next: FolioCanvasSettings = {
      ...saved,
      mode: "active",
      enableAgentTools: baseFlags.enableAgentTools,
      allowFolioStageAgents: baseFlags.allowFolioStageAgents,
      storageDir: storage.normalized,
    };
    return { ok: true, settings: next };
  }
  const sourceKind: FolioCanvasSettings["takeoverSourceKind"] = isNewInstall || isUnverifiedNewInstall
    ? "new_install"
    : candidate?.sourceKind === "directory"
      ? "directory"
      : "managed";
  const next: FolioCanvasSettings = {
    ...saved,
    mode: "active",
    enableAgentTools: baseFlags.enableAgentTools,
    allowFolioStageAgents: baseFlags.allowFolioStageAgents,
    storageDir: storage.normalized,
    takeoverCompletedAt: new Date().toISOString(),
    takeoverSourceRevision: preview?.sourceSettingsRevision || saved.takeoverSourceRevision,
    takeoverSourceKind: sourceKind,
    takeoverSourcePath: candidate?.configuredSourcePath,
    takeoverChallengeId:
      candidate?.challengeId ?? preview?.acknowledgedChallengeId ?? saved.takeoverChallengeId,
    takeoverOperatorChecked: candidate?.requiresOperatorCheck
      ? input.confirmations?.operatorChecked === true
      : saved.takeoverOperatorChecked,
    takeoverOperatorConfirmedAbsence: isUnverifiedNewInstall
      ? input.confirmations?.operatorConfirmedAbsence === true
      : saved.takeoverOperatorConfirmedAbsence,
  };
  return { ok: true, settings: next };
}

export interface CanvasTakeoverDraft {
  enableAgentTools: boolean;
  allowFolioStageAgents: boolean;
  storageDir: string;
}

function legacyHandoffForDraft(
  runtime: CanvasRuntimeState | null | undefined,
  savedMode: FolioCanvasMode,
): CanvasHandoffPreview | null {
  if (savedMode === "active" || !runtime || runtime.state === "active") return null;
  const kind = runtime.candidate?.kind;
  if (kind === "already_active" || kind === "disabled" || kind === "new_install" || kind === "legacy_active") {
    return null;
  }
  if (runtime.state === "takeover_confirmation_required") return runtime.handoffPreview ?? null;
  if (
    runtime.state === "disabled" &&
    (kind === "directory_upgrade" ||
      kind === "managed_upgrade" ||
      kind === "transition_pending_ack" ||
      kind === "transition_invalid" ||
      kind === "disabled_slot")
  ) {
    return runtime.handoffPreview ?? null;
  }
  return null;
}

/**
 * Initial form values for the Canvas settings panel. Only a pending takeover entry reads the
 * fresh legacy handoff values; active/disabled forms always start from current saved fields.
 * A missing saved boolean defaults to true for a brand-new install, never an implicit false.
 */
export function initialCanvasTakeoverDraft(
  runtime: CanvasRuntimeState | null | undefined,
  savedInput?: unknown,
): CanvasTakeoverDraft {
  const saved = normalizeFolioCanvasSettings(savedInput ?? {});
  const preview = legacyHandoffForDraft(runtime, saved.mode);
  return {
    enableAgentTools:
      typeof preview?.enableAgentTools === "boolean"
        ? preview.enableAgentTools
        : typeof saved.enableAgentTools === "boolean"
          ? saved.enableAgentTools
          : true,
    allowFolioStageAgents:
      typeof preview?.allowFolioStageAgents === "boolean"
        ? preview.allowFolioStageAgents
        : typeof saved.allowFolioStageAgents === "boolean"
          ? saved.allowFolioStageAgents
          : true,
    storageDir: typeof preview?.storageDir === "string" ? preview.storageDir : saved.storageDir,
  };
}

/**
 * Identity of the form source context. Runtime pushes that only change timestamps, lease
 * status or messages keep the same key so unsaved user edits survive.
 */
export function canvasTakeoverDraftResetKey(
  runtime: CanvasRuntimeState | null | undefined,
  savedInput?: unknown,
): string {
  const saved = normalizeFolioCanvasSettings(savedInput ?? {});
  const preview = legacyHandoffForDraft(runtime, saved.mode);
  return JSON.stringify({
    state: runtime?.state ?? null,
    candidateKind:
      runtime?.state === "takeover_confirmation_required"
        ? runtime.candidate?.kind ?? null
        : null,
    candidateChallengeId: runtime?.candidate?.challengeId ?? null,
    preview: preview
      ? {
          status: preview.status,
          freshness: preview.freshness,
          acknowledgedAt: preview.acknowledgedAt,
          acknowledgedChallengeId: preview.acknowledgedChallengeId,
          enableAgentTools: preview.enableAgentTools,
          allowFolioStageAgents: preview.allowFolioStageAgents,
          storageDir: preview.storageDir,
          sourcePath: preview.sourcePath,
          sourceSettingsRevision: preview.sourceSettingsRevision,
        }
      : null,
    saved: [
      saved.mode,
      saved.enableAgentTools ?? null,
      saved.allowFolioStageAgents ?? null,
      saved.storageDir,
      saved.takeoverChallengeId ?? null,
      saved.takeoverSourceKind ?? null,
      saved.takeoverSourcePath ?? null,
    ],
  });
}

export const folioCanvasRuntimeStateSub = defineSubscription({
  name: "folio.canvas_runtime_state",
  input: z.object({}),
  event: canvasRuntimeStateSchema,
});

export const folioCanvasRuntimeRefreshRpc = defineRpc({
  name: "folio.canvas_runtime_refresh",
  input: z.object({}),
  output: canvasRuntimeStateSchema,
});
