import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  buildFolioSettingsSavePayload,
  type SaveFolioSettings,
} from "../shared/contract.js";
import {
  canvasStorageValidateRpc,
  type FolioCanvasSettings,
} from "../shared/canvas-settings.js";
import {
  canvasSettingsStatusLabel,
  canvasStageToolsHint,
  type FolioSettingsFormValues,
  isCanvasStorageValidationCurrent,
  sameCanvasSettings,
  shouldShowCanvasActiveRoot,
  type CanvasSettingsValidationContext,
  type CanvasStorageValidationResult,
} from "./canvas-settings-logic.js";
import { useCanvasState } from "./canvas/storage-generation.js";

export function CanvasLocalSettingsSection({
  values,
  revision,
  save,
  saveError,
  saving,
  theme,
  layout,
}: {
  values: FolioSettingsFormValues;
  revision: string;
  save: SaveFolioSettings;
  saveError: string | null;
  saving: boolean;
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
}) {
  const validate = useRpc(canvasStorageValidateRpc);
  const canvasState = useCanvasState();
  const baseline = values.canvas;

  const [draft, setDraft] = useState<FolioCanvasSettings>(baseline);
  const [instance, setInstance] = useState(0);
  const [inputEpoch, setInputEpoch] = useState(0);
  const [localError, setLocalError] = useState("");
  const [activeBaseDir, setActiveBaseDir] = useState<string | null>(null);
  const [savedSuccess, setSavedSuccess] = useState(false);
  const [submitBusy, setSubmitBusy] = useState(false);
  const [committing, setCommitting] = useState(false);

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const valuesRef = useRef(values);
  valuesRef.current = values;
  const revisionRef = useRef(revision);
  revisionRef.current = revision;
  const instanceRef = useRef(instance);
  instanceRef.current = instance;
  const validateRef = useRef(validate);
  validateRef.current = validate;
  const validationTokenRef = useRef(0);
  const previousCandidateRef = useRef(draft.storageDir);
  const previousBaselineRef = useRef(baseline);
  const lastSavedDraftRef = useRef<FolioCanvasSettings | null>(null);

  const busy = saving || submitBusy;
  const dirty = !sameCanvasSettings(draft, baseline);
  const persistedError =
    draft.storageDir === baseline.storageDir ? canvasState?.storageError ?? "" : "";
  const fieldError = localError || persistedError;
  const activeRoot = activeBaseDir ?? canvasState?.storageRoot ?? null;
  const showActiveRoot = shouldShowCanvasActiveRoot({
    draftStorageDir: draft.storageDir,
    savedStorageDir: baseline.storageDir,
    error: fieldError,
  });
  const statusText = canvasSettingsStatusLabel({
    saving: busy,
    error: Boolean(fieldError || saveError),
    dirty,
    saved: savedSuccess && !dirty,
  });

  const bumpInstance = () => {
    validationTokenRef.current += 1;
    instanceRef.current += 1;
    setInstance(instanceRef.current);
  };

  const validationIsCurrent = (
    token: number,
    request: CanvasSettingsValidationContext,
  ): boolean =>
    token === validationTokenRef.current &&
    isCanvasStorageValidationCurrent(request, {
      candidateStorageDir: draftRef.current.storageDir,
      revision: revisionRef.current,
      instance: instanceRef.current,
      cancelled: false,
    });

  const updateDraft = (patch: Partial<FolioCanvasSettings>) => {
    const next = { ...draftRef.current, ...patch };
    draftRef.current = next;
    setDraft(next);
    setSavedSuccess(false);
    if ("storageDir" in patch) {
      validationTokenRef.current += 1;
      setLocalError("");
    }
  };

  // Discard the host check whenever the candidate, form instance, or baseline revision changes.
  useEffect(() => {
    const candidate = draft.storageDir;
    if (previousCandidateRef.current === candidate) return;
    previousCandidateRef.current = candidate;
    if (candidate === valuesRef.current.canvas.storageDir) {
      setLocalError("");
      setActiveBaseDir(null);
      return;
    }
    const token = ++validationTokenRef.current;
    const request: CanvasSettingsValidationContext = {
      candidateStorageDir: candidate,
      revision: revisionRef.current,
      instance: instanceRef.current,
    };
    let pending: Promise<CanvasStorageValidationResult>;
    try {
      pending = Promise.resolve(validateRef.current({ candidateStorageDir: candidate }));
    } catch (error) {
      setLocalError(
        error instanceof Error ? `无法校验存储目录：${error.message}` : "无法校验存储目录。",
      );
      return;
    }
    void pending
      .then((result) => {
        if (!validationIsCurrent(token, request)) return;
        setActiveBaseDir(result.activeBaseDir);
        setLocalError(result.ok ? "" : result.error ?? "存储目录无效。");
      })
      .catch((error: unknown) => {
        if (!validationIsCurrent(token, request)) return;
        setLocalError(
          error instanceof Error ? `无法校验存储目录：${error.message}` : "无法校验存储目录。",
        );
      });
    return () => {
      if (validationTokenRef.current === token) validationTokenRef.current += 1;
    };
    // Only a candidate path edit should start a check; refs carry the current form context.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.storageDir]);

  useEffect(() => {
    if (previousBaselineRef.current === baseline) return;
    const previous = previousBaselineRef.current;
    previousBaselineRef.current = baseline;
    if (sameCanvasSettings(previous, baseline)) return;
    const ownSaved =
      lastSavedDraftRef.current !== null &&
      sameCanvasSettings(lastSavedDraftRef.current, baseline);
    if (ownSaved) lastSavedDraftRef.current = null;
    validationTokenRef.current += 1;
    instanceRef.current += 1;
    setInstance(instanceRef.current);
    draftRef.current = baseline;
    previousCandidateRef.current = baseline.storageDir;
    setDraft(baseline);
    setLocalError("");
    setActiveBaseDir(null);
    setInputEpoch((epoch) => epoch + 1);
    if (!ownSaved) setSavedSuccess(false);
    // Baseline field values are the identity of a persisted canvas settings change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    baseline.enabled,
    baseline.enableAgentTools,
    baseline.allowFolioStageAgents,
    baseline.storageDir,
  ]);

  useEffect(() => {
    return () => {
      validationTokenRef.current += 1;
    };
  }, []);

  const cancel = () => {
    if (saving || committing) return;
    const currentBaseline = valuesRef.current.canvas;
    bumpInstance();
    draftRef.current = currentBaseline;
    previousCandidateRef.current = currentBaseline.storageDir;
    setDraft(currentBaseline);
    setLocalError("");
    setActiveBaseDir(null);
    setSavedSuccess(false);
    setInputEpoch((epoch) => epoch + 1);
  };

  const submit = async () => {
    if (busy || !dirty) return;
    setLocalError("");
    setSubmitBusy(true);
    const request: CanvasSettingsValidationContext = {
      candidateStorageDir: draftRef.current.storageDir,
      revision: revisionRef.current,
      instance: instanceRef.current,
    };
    const token = ++validationTokenRef.current;
    try {
      let result: CanvasStorageValidationResult;
      try {
        result = await validateRef.current({
          candidateStorageDir: request.candidateStorageDir,
        });
      } catch (error) {
        if (validationIsCurrent(token, request)) {
          setLocalError(
            error instanceof Error ? `无法校验存储目录：${error.message}` : "无法校验存储目录。",
          );
        }
        return;
      }
      if (!validationIsCurrent(token, request)) return;
      setActiveBaseDir(result.activeBaseDir);
      if (!result.ok) {
        setLocalError(result.error ?? "存储目录无效。");
        return;
      }
      const nextCanvas: FolioCanvasSettings = {
        enabled: draftRef.current.enabled,
        enableAgentTools: draftRef.current.enableAgentTools,
        allowFolioStageAgents: draftRef.current.allowFolioStageAgents,
        storageDir: result.normalized,
      };
      if (
        draftRef.current.storageDir !== request.candidateStorageDir ||
        revisionRef.current !== request.revision ||
        instanceRef.current !== request.instance
      ) {
        return;
      }
      const payload = buildFolioSettingsSavePayload(valuesRef.current, { canvas: nextCanvas });
      setCommitting(true);
      const saved = await save(payload, request.revision).finally(() => setCommitting(false));
      if (!saved) return;
      lastSavedDraftRef.current = nextCanvas;
      previousCandidateRef.current = nextCanvas.storageDir;
      draftRef.current = nextCanvas;
      setDraft(nextCanvas);
      setLocalError("");
      setSavedSuccess(true);
      setInputEpoch((epoch) => epoch + 1);
    } finally {
      setSubmitBusy(false);
    }
  };

  const fontSizeSm = theme.fontSize?.sm ?? 12;
  const fontSizeBase = theme.fontSize?.base ?? 14;
  const horizontalPadding = layout.compact ? 12 : 16;

  return (
    <SettingsSection
      title="本地画布"
      info="无需连接 Folio 站点。画布和批注保存在这台主机上。"
    >
      <SettingsCard>
        <SettingsSwitch
          label="启用画布"
          hint="关闭后保留原稿、图片和批注。"
          value={draft.enabled}
          disabled={busy}
          onValueChange={(enabled: boolean) => updateDraft({ enabled })}
        />
        <SettingsSwitch
          label="允许 Agent 使用画布工具"
          hint="在交互对话中创建和修改画布。"
          value={draft.enableAgentTools}
          disabled={busy || !draft.enabled}
          onValueChange={(enableAgentTools: boolean) => updateDraft({ enableAgentTools })}
        />
        <SettingsSwitch
          label="允许 Folio 阶段 Agent 使用画布工具"
          hint={canvasStageToolsHint(draft.enableAgentTools)}
          value={draft.allowFolioStageAgents}
          disabled={busy || !draft.enabled || !draft.enableAgentTools}
          onValueChange={(allowFolioStageAgents: boolean) =>
            updateDraft({ allowFolioStageAgents })
          }
        />
        <SettingsInput
          key={`canvas-storage-root-${inputEpoch}`}
          label="画布存储目录"
          hint="留空使用默认目录。更换目录不会移动已有画布。"
          error={fieldError || undefined}
          initialValue={draft.storageDir}
          placeholder="本机默认目录"
          disabled={busy || !draft.enabled}
          onChangeText={(storageDir: string) => updateDraft({ storageDir })}
        />
        {showActiveRoot ? (
          <View style={{ paddingHorizontal: horizontalPadding, paddingBottom: 10 }}>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: fontSizeSm,
                lineHeight: 18,
              }}
            >
              {activeRoot ? `仍在使用：${activeRoot}` : "当前没有启用的画布目录；未切换到其他位置。"}
            </Text>
          </View>
        ) : null}
      </SettingsCard>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: layout.compact ? 0 : 2,
        }}
      >
        <Text
          accessibilityRole="text"
          style={{
            color:
              savedSuccess && !dirty && !fieldError && !saveError
                ? theme.colors.statusSuccess
                : fieldError || saveError
                  ? theme.colors.statusDanger
                  : theme.colors.foregroundMuted,
            fontSize: fontSizeSm,
            flexShrink: 1,
          }}
        >
          {statusText}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="取消本地画布设置"
            disabled={saving || committing || !dirty}
            onPress={cancel}
            style={{
              paddingVertical: 8,
              paddingHorizontal: 14,
              borderRadius: 8,
              opacity: saving || committing || !dirty ? 0.5 : 1,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeBase, fontWeight: "600" }}>
              取消
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="保存本地画布设置"
            disabled={busy || !dirty}
            onPress={() => void submit()}
            style={{
              paddingVertical: 8,
              paddingHorizontal: 16,
              borderRadius: 8,
              backgroundColor: theme.colors.accent,
              opacity: busy || !dirty ? 0.5 : 1,
            }}
          >
            <Text style={{ color: theme.colors.accentForeground, fontSize: fontSizeBase, fontWeight: "600" }}>
              {busy ? "正在保存…" : "保存"}
            </Text>
          </Pressable>
        </View>
      </View>
      {saveError ? (
        <Text
          style={{
            color: theme.colors.statusDanger,
            fontSize: fontSizeSm,
            paddingHorizontal: layout.compact ? 0 : 2,
          }}
        >
          保存失败：{saveError}
        </Text>
      ) : null}
    </SettingsSection>
  );
}
