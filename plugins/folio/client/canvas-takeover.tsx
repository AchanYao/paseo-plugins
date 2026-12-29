import { type PluginSurfaceProps, useRpc, useSubscription } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  CANVAS_OPERATOR_CHECK_COMMAND,
  folioCanvasRuntimeStateSub,
  folioCanvasRuntimeRefreshRpc,
  buildCanvasConfirmationSettings,
  canvasTakeoverDraftResetKey,
  initialCanvasTakeoverDraft,
  normalizeFolioCanvasSettings,
  type CanvasRuntimeState,
  type CanvasTakeoverConfirmations,
  type CanvasTakeoverCandidate,
  type FolioCanvasSettings,
} from "../shared/canvas-takeover.js";

export interface CanvasTakeoverSettingsProps {
  theme: PluginSurfaceProps["theme"];
  /** Runtime state pushed by `folio.canvas_runtime_state`; when omitted the component subscribes itself. */
  runtime?: CanvasRuntimeState | null;
  /** Currently persisted Folio Canvas settings (mode unconfigured/active/disabled). */
  canvas?: FolioCanvasSettings;
  saving?: boolean;
  /** Persists the full Canvas settings object through Folio's exact-revision settings save. */
  onSave: (next: FolioCanvasSettings, confirmations: CanvasTakeoverConfirmations) => Promise<boolean> | boolean;
  onRefresh?: () => void;
}

export interface CanvasTakeoverNoticeProps {
  runtime: CanvasRuntimeState | null | undefined;
  theme: PluginSurfaceProps["theme"];
  onOpenSettings?: () => void;
}

function candidateBadge(candidate: CanvasTakeoverCandidate | null): string | null {
  if (!candidate) return null;
  switch (candidate.kind) {
    case "new_install":
      return "全新安装";
    case "new_install_unverified":
      return "首次启用待核对";
    case "directory_upgrade":
      return "同槽目录升级";
    case "managed_upgrade":
      return "受管安装升级";
    case "transition_pending_ack":
      return "等待过渡版新鲜确认";
    case "transition_invalid":
      return "交接快照非法";
    case "legacy_active":
      return "旧 Canvas 活跃";
    case "disabled_slot":
      return "停用槽位换包";
    case "takeover_ready":
      return "可确认接管";
    case "already_active":
      return "已激活";
    case "disabled":
      return "已停用";
    case "existing_legacy_data":
      return "存在旧数据";
  }
}

function stateTone(state: CanvasRuntimeState): "danger" | "warning" | "success" | "muted" {
  if (state.state === "legacy_canvas_active") return "danger";
  if (state.state === "takeover_confirmation_required") return "warning";
  if (state.state === "active") return "success";
  return "muted";
}

export function CanvasTakeoverNotice({ runtime, theme, onOpenSettings }: CanvasTakeoverNoticeProps) {
  if (!runtime || runtime.state === "active" || runtime.state === "disabled") return null;
  const tone = stateTone(runtime);
  const color =
    tone === "danger"
      ? theme.colors.statusDanger
      : tone === "warning"
        ? theme.colors.statusWarning
        : theme.colors.foregroundMuted;
  const fontSizeSm = theme.fontSize?.sm ?? 12;
  const fontSizeBase = theme.fontSize?.base ?? 14;
  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 10,
        padding: 12,
        gap: 8,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <Text style={{ color, fontSize: fontSizeBase, fontWeight: "600" }}>Canvas 升级/接管待处理</Text>
      <Text style={{ color: theme.colors.foreground, fontSize: fontSizeSm }}>{runtime.message}</Text>
      {runtime.candidate?.requiresOperatorCheck ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm }}>
          请运行 `{CANVAS_OPERATOR_CHECK_COMMAND}` 核对来源、修订与 running 状态。
        </Text>
      ) : null}
      {onOpenSettings ? (
        <Pressable
          accessibilityRole="button"
          onPress={onOpenSettings}
          style={{
            alignSelf: "flex-start",
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: fontSizeSm }}>打开 Canvas 接管设置</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function CanvasTakeoverSettings({
  theme,
  runtime: runtimeProp,
  canvas,
  saving = false,
  onSave,
  onRefresh,
}: CanvasTakeoverSettingsProps) {
  const [liveRuntime, setLiveRuntime] = useState<CanvasRuntimeState | null>(null);
  const refreshRuntime = useRpc(folioCanvasRuntimeRefreshRpc);
  const subscription = useSubscription(folioCanvasRuntimeStateSub, {}, (event) => {
    setLiveRuntime(event);
  });
  const runtime = runtimeProp ?? liveRuntime;
  const saved = normalizeFolioCanvasSettings(canvas ?? {});
  const candidate = runtime?.candidate ?? null;
  const resetKey = canvasTakeoverDraftResetKey(runtime, saved);
  const [draft, setDraft] = useState(() => initialCanvasTakeoverDraft(runtime, saved));
  const [operatorChecked, setOperatorChecked] = useState(false);
  const [operatorConfirmedAbsence, setOperatorConfirmedAbsence] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (subscription.status !== "live" && runtimeProp === undefined) {
      setLiveRuntime(null);
    }
  }, [subscription.status, runtimeProp]);

  useEffect(() => {
    setDraft(initialCanvasTakeoverDraft(runtime, saved));
    setOperatorChecked(false);
    setOperatorConfirmedAbsence(false);
    setError("");
  }, [resetKey]);

  const fontSizeSm = theme.fontSize?.sm ?? 12;
  const fontSizeBase = theme.fontSize?.base ?? 14;
  const requiresOperatorCheck = candidate?.requiresOperatorCheck === true;
  const isUnverifiedNewInstall = candidate?.kind === "new_install_unverified";
  const isNewInstall = candidate?.kind === "new_install" || isUnverifiedNewInstall;
  const isDisabled = runtime?.state === "disabled";
  const isManualDisabled =
    isDisabled && (candidate === null || candidate.kind === "disabled");
  const isManualActiveEdit =
    runtime?.state === "active" ||
    (saved.mode === "active" &&
      (runtime?.reason === "storage_dir_invalid" || runtime?.reason === "handoff_settings_invalid"));
  const confirmAllowed = (() => {
    if (!runtime) return false;
    if (isManualDisabled || isManualActiveEdit) return true;
    if (isNewInstall) {
      if (isUnverifiedNewInstall && !operatorConfirmedAbsence) return false;
      return true;
    }
    if (!runtime.canConfirmTakeover || !candidate?.canConfirm) return false;
    if (requiresOperatorCheck && !operatorChecked) return false;
    return true;
  })();

  const submitEnable = async () => {
    setError("");
    setNotice("");
    if (!runtime) {
      setError("尚未收到画布运行时状态。");
      return;
    }
    const built = buildCanvasConfirmationSettings({
      canvas: saved,
      runtime,
      draft,
      confirmations: { operatorChecked, operatorConfirmedAbsence },
    });
    if (!built.ok) {
      setError(built.message);
      return;
    }
    const ok = await onSave(built.settings, { operatorChecked, operatorConfirmedAbsence });
    if (ok) setNotice("已保存 Canvas 接管设置。");
  };

  const submitDisable = async () => {
    setError("");
    setNotice("");
    const next: FolioCanvasSettings = {
      ...saved,
      mode: "disabled",
      enableAgentTools:
        typeof saved.enableAgentTools === "boolean" ? saved.enableAgentTools : draft.enableAgentTools,
      allowFolioStageAgents:
        typeof saved.allowFolioStageAgents === "boolean"
          ? saved.allowFolioStageAgents
          : draft.allowFolioStageAgents,
      storageDir: saved.storageDir,
    };
    const ok = await onSave(next, { operatorChecked: false, operatorConfirmedAbsence: false });
    if (ok) setNotice("已停用 Canvas。");
  };

  if (!runtime) {
    return (
      <SettingsSection title="Canvas 接管">
        <SettingsCard>
          <SettingsRow
            label="正在等待画布运行时状态…"
            hint="若宿主未提供运行时订阅，请确认 Folio 服务端已注册 folio.canvas_runtime_state。"
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const handoffPreview = runtime.handoffPreview;
  const conflictList = runtime.conflictPlugins;

  return (
    <>
      <SettingsSection
        title="Canvas 接管与写权"
        info="Canvas 是 Folio 内置的本地能力；没有站点或令牌也可独立使用。接管旧 Canvas 只会继承其两个工具开关（包含 false）与存储目录，不会覆盖其他 Folio 设置。"
      >
        <SettingsCard>
          <SettingsRow
            label={`当前状态：${runtime.state === "active" ? "已激活" : runtime.state === "legacy_canvas_active" ? "旧写者隔离" : runtime.state === "disabled" ? "已停用" : "待确认接管"}`}
            hint={runtime.message}
          />
          {candidateBadge(candidate) ? (
            <SettingsRow label="候选类型" hint={candidateBadge(candidate) ?? ""} />
          ) : null}
          {runtime.reason !== "none" ? <SettingsRow label="原因码" hint={runtime.reason} /> : null}
          {runtime.effectiveSettings.storageRoot ? (
            <SettingsRow
              label="当前有效存储根"
              hint={`${runtime.effectiveSettings.storageRoot}${runtime.effectiveSettings.isCustom ? "（自定义）" : "（默认）"}`}
            />
          ) : null}
          {runtime.effectiveSettings.storageError ? (
            <SettingsRow label="存储目录错误" hint={runtime.effectiveSettings.storageError} />
          ) : null}
          {conflictList.length > 0 ? (
            <SettingsRow
              label="检测到的冲突插件"
              hint={conflictList
                .map((item) => `${item.id}（${item.source}${item.path ? ` · ${item.path}` : ""}${item.enabled ? "" : " · 已停用"}）`)
                .join("；")}
            />
          ) : null}
          {handoffPreview ? (
            <SettingsRow
              label="旧 Canvas 交接快照"
              hint={`状态 ${handoffPreview.status} · 新鲜度 ${handoffPreview.freshness} · 设置修订 ${handoffPreview.sourceSettingsRevision || "—"} · 来源 ${handoffPreview.sourceKind} · 路径核对 ${
                handoffPreview.pathVerified === null ? "需操作员核对" : handoffPreview.pathVerified ? "声明一致，仍需操作员核对" : "不一致"
              }${handoffPreview.pathVerified === null ? "" : ` · ${handoffPreview.sourcePath}`}`}
            />
          ) : null}
          {candidate?.steps && candidate.steps.length > 0 ? (
            <SettingsRow label="操作步骤" hint={candidate.steps.join(" → ")} />
          ) : null}
          {runtime.candidate?.requiresOperatorCheck || runtime.reason === "config_unavailable" ? (
            <SettingsRow
              label="公开操作员核对"
              hint={`请在终端运行 \`${CANVAS_OPERATOR_CHECK_COMMAND}\`，确认过渡版来源、修订/版本和 running 状态；不要以旧写者存在作为安全证明。`}
            />
          ) : null}
        </SettingsCard>

        <SettingsCard>
          <SettingsSwitch
            label="启用对话内 Agent 画布工具"
            hint="接管旧设置时保留原 false 值；未确认前默认关闭。"
            value={draft.enableAgentTools}
            onValueChange={(enableAgentTools: boolean) =>
              setDraft((current) => ({ ...current, enableAgentTools }))
            }
            disabled={saving}
          />
          <SettingsSwitch
            label="允许 Folio 阶段 Agent 使用画布工具"
            hint="接管旧设置时保留原 false 值；受上项总开关约束。"
            value={draft.allowFolioStageAgents}
            onValueChange={(allowFolioStageAgents: boolean) =>
              setDraft((current) => ({ ...current, allowFolioStageAgents }))
            }
            disabled={saving}
          />
          <SettingsInput
            key={resetKey}
            label="画布数据存储目录"
            hint="留空使用默认 PASEO_HOME/canvas-data；自定义必须是本机专用绝对路径，禁止根目录、UNC 与 .. 穿越（保留旧自定义目录）。"
            initialValue={draft.storageDir}
            placeholder="留空使用默认私有目录"
            error={error || null}
            disabled={saving}
            onChangeText={(storageDir: string) =>
              setDraft((current) => ({ ...current, storageDir }))
            }
          />
          {requiresOperatorCheck && runtime.canConfirmTakeover && !isUnverifiedNewInstall ? (
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{ checked: operatorChecked }}
              onPress={() => setOperatorChecked((value) => !value)}
              style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, paddingVertical: 4 }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontSizeBase }}>
                {operatorChecked ? "☑" : "☐"}
              </Text>
              <Text style={{ color: theme.colors.foreground, fontSize: fontSizeSm, flex: 1 }}>
                我已运行 `{CANVAS_OPERATOR_CHECK_COMMAND}`，核对过渡版来源/修订与 running 状态，并确认没有其他旧 Canvas 写者。
              </Text>
            </Pressable>
          ) : null}
          {isUnverifiedNewInstall ? (
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{ checked: operatorConfirmedAbsence }}
              onPress={() => setOperatorConfirmedAbsence((value) => !value)}
              style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, paddingVertical: 4 }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontSizeBase }}>
                {operatorConfirmedAbsence ? "☑" : "☐"}
              </Text>
              <Text style={{ color: theme.colors.foreground, fontSize: fontSizeSm, flex: 1 }}>
                宿主配置投影不可用；我已运行 `{CANVAS_OPERATOR_CHECK_COMMAND}` 明确核对没有旧 Canvas 安装或运行。
              </Text>
            </Pressable>
          ) : null}
          <SettingsAction
            label={
              runtime.state === "active" || isManualActiveEdit
                ? "保存 Canvas 设置"
                : isDisabled
                  ? "启用 Canvas"
                  : isNewInstall
                    ? "确认并启用 Canvas"
                    : "确认接管并启用 Canvas"
            }
            hint={
              runtime.state === "active" || isManualActiveEdit
                ? "保存将更新当前已激活的 Canvas 设置（保持开关与目录）。"
                : isDisabled
                  ? candidate?.kind === "disabled"
                    ? "显式启用 Canvas 并保存当前开关与目录；不会覆盖 Folio 站点/令牌等其他设置。"
                    : "检测到旧 Canvas 槽位：需先完成同槽过渡版运行、新鲜交接与操作员核对后才能启用。"
                  : "仅当交接为本次新鲜确认且满足操作员核对时可确认；不会覆盖 Folio 站点/令牌等其他设置。"
            }
            actionLabel={
              saving
                ? "保存中…"
                : runtime.state === "active" || isManualActiveEdit
                  ? "保存"
                  : isDisabled
                    ? "启用"
                    : "确认"
            }
            disabled={saving || !confirmAllowed}
            onPress={() => void submitEnable()}
          />
          {runtime.state === "active" || runtime.state === "takeover_confirmation_required" ? (
            <SettingsAction
              label="停用 Canvas"
              hint="停用只改变 Folio Canvas 设置，不卸载、不移动或删除旧数据与旧设置。"
              actionLabel={saving ? "保存中…" : "停用"}
              disabled={saving}
              onPress={() => void submitDisable()}
            />
          ) : null}
          <Pressable accessibilityRole="button" onPress={onRefresh ?? (() => {
            void refreshRuntime({}).then(setLiveRuntime, () => setError("无法重新核对当前接管状态。"));
          })} style={{ alignSelf: "flex-start", paddingVertical: 4 }}>
            <Text style={{ color: theme.colors.accent, fontSize: fontSizeSm }}>重新检查当前接管/写权状态</Text>
          </Pressable>
        </SettingsCard>
      </SettingsSection>
      {notice ? (
        <Text style={{ color: theme.colors.statusSuccess, fontSize: fontSizeSm, paddingHorizontal: 4 }}>
          {notice}
        </Text>
      ) : null}
      {error ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: fontSizeSm, paddingHorizontal: 4 }}>
          {error}
        </Text>
      ) : null}
    </>
  );
}
