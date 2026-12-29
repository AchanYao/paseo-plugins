import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type {
  CanvasHandoffCardEvaluation,
  CanvasHandoffCandidateCard,
  CanvasHandoffFileReceipt,
  CanvasHandoffLaunchDraft,
  CanvasHandoffLaunchSource,
  CanvasHandoffOperation,
  CanvasHandoffSelection,
} from "../shared/handoff.js";
import {
  effectiveHandoffNotes,
  formatHandoffMiB,
  formatHandoffSourceLabel,
  handoffFileCounts,
  handoffFileStatusLabel,
  handoffFileStatusTone,
  handoffOperationCanAbandon,
  handoffOperationCanReconcile,
  handoffOperationCanStart,
  handoffOperationCanStartNew,
  handoffOperationCanRetryStart,
  handoffOperationCanRetryUploads,
  handoffOperationHeadline,
  handoffOperationNotices,
  handoffOperationStartStatus,
  handoffOperationWakeStatus,
  resolveHandoffCardBlock,
  type HandoffPreflightReady,
} from "./handoff-logic.js";

export type HandoffTheme = {
  colors: {
    surface0: string;
    surface1: string;
    surface2: string;
    border: string;
    foreground: string;
    foregroundMuted: string;
    accent: string;
    accentForeground: string;
    statusSuccess?: string;
    statusWarning: string;
    statusDanger: string;
  };
  fontSize?: { sm?: number };
};

type Tone = "ok" | "bad" | "warn" | "neutral";

function stylesFor(theme: HandoffTheme, compact: boolean) {
  const toneColor = (tone: Tone): string => {
    switch (tone) {
      case "ok":
        return theme.colors.statusSuccess ?? theme.colors.accent;
      case "bad":
        return theme.colors.statusDanger;
      case "warn":
        return theme.colors.statusWarning;
      default:
        return theme.colors.foregroundMuted;
    }
  };
  return {
    toneColor,
    root: {
      gap: compact ? 8 : 10,
      padding: compact ? 10 : 12,
      borderRadius: 8,
      backgroundColor: theme.colors.surface1,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    section: {
      gap: compact ? 8 : 10,
      padding: compact ? 10 : 12,
      borderRadius: 8,
      backgroundColor: theme.colors.surface1,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    card: {
      gap: 6,
      padding: compact ? 8 : 10,
      borderRadius: 8,
      backgroundColor: theme.colors.surface0,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    row: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "space-between" as const,
      gap: 8,
      flexWrap: "wrap" as const,
    },
    rowLeft: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 8,
      flexWrap: "wrap" as const,
      flexShrink: 1,
    },
    heading: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600" as const },
    cardTitle: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600" as const },
    title: { color: theme.colors.foreground, fontSize: compact ? 18 : 20, fontWeight: "600" as const },
    label: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
    hint: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 },
    error: { color: theme.colors.statusDanger, fontSize: 13, lineHeight: 19 },
    warning: { color: theme.colors.statusWarning, fontSize: 13, lineHeight: 19 },
    success: { color: theme.colors.statusSuccess ?? theme.colors.accent, fontSize: 13, lineHeight: 19 },
    notice: {
      gap: 6,
      paddingHorizontal: 10,
      paddingVertical: 8,
      borderRadius: 8,
      backgroundColor: theme.colors.surface2,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    noticeWarn: { borderColor: theme.colors.statusWarning },
    noticeBad: { borderColor: theme.colors.statusDanger },
    noticeOk: { borderColor: theme.colors.statusSuccess ?? theme.colors.accent },
    noticeTitle: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
    chips: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
    chip: {
      maxWidth: "100%" as const,
      paddingVertical: 5,
      paddingHorizontal: 10,
      borderRadius: 8,
      backgroundColor: theme.colors.surface2,
    },
    chipOn: { backgroundColor: theme.colors.accent },
    chipDisabled: { opacity: 0.55 },
    chipText: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
    chipOnText: { color: theme.colors.accentForeground, fontSize: 13, fontWeight: "600" as const },
    checkboxRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 10 },
    checkbox: {
      width: 20,
      height: 20,
      borderRadius: 4,
      borderWidth: 2,
      borderColor: theme.colors.accent,
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    checkboxOn: { backgroundColor: theme.colors.accent },
    checkboxMark: { color: theme.colors.accentForeground, fontSize: 13, fontWeight: "700" as const, lineHeight: 16 },
    checkboxLabel: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const, flexShrink: 1 },
    link: { color: theme.colors.accent, fontSize: 13, fontWeight: "600" as const },
    linkMuted: { color: theme.colors.foregroundMuted, fontSize: 13, fontWeight: "600" as const },
    button: {
      alignSelf: "flex-start" as const,
      paddingVertical: 9,
      paddingHorizontal: 16,
      borderRadius: 8,
      backgroundColor: theme.colors.accent,
    },
    buttonDisabled: { opacity: 0.5 },
    buttonText: { color: theme.colors.accentForeground, fontSize: 14, fontWeight: "600" as const },
    secondaryButton: {
      alignSelf: "flex-start" as const,
      paddingVertical: 8,
      paddingHorizontal: 14,
      borderRadius: 8,
      backgroundColor: theme.colors.surface2,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    secondaryButtonText: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
    stamp: { fontSize: 12, fontWeight: "700" as const },
    badge: {
      paddingVertical: 2,
      paddingHorizontal: 8,
      borderRadius: 6,
      backgroundColor: theme.colors.surface2,
    },
    badgeText: { fontSize: 12, fontWeight: "600" as const },
    meta: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 },
    mono: { color: theme.colors.foregroundMuted, fontSize: 12 },
    footerRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "space-between" as const,
      gap: 8,
      flexWrap: "wrap" as const,
    },
    buttonRow: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, alignItems: "center" as const },
    busyWrap: { alignItems: "center" as const, gap: 8, paddingVertical: 32 },
    pickerHeader: { gap: 4 },
  };
}

function Checkbox({
  label,
  checked,
  disabled,
  accessibilityLabel,
  onPress,
  s,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  accessibilityLabel: string;
  onPress: () => void;
  s: ReturnType<typeof stylesFor>;
}) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked, disabled: Boolean(disabled) }}
      disabled={Boolean(disabled)}
      onPress={onPress}
      style={[s.checkboxRow, disabled ? s.chipDisabled : null]}
    >
      <View style={[s.checkbox, checked ? s.checkboxOn : null]}>
        {checked ? <Text style={s.checkboxMark}>✓</Text> : null}
      </View>
      <Text style={s.checkboxLabel}>{label}</Text>
    </Pressable>
  );
}

function Notice({
  tone,
  title,
  text,
  children,
  s,
}: {
  tone: "warn" | "bad" | "ok";
  title?: string;
  text?: string;
  children?: ReactNode;
  s: ReturnType<typeof stylesFor>;
}) {
  const style = tone === "bad" ? s.noticeBad : tone === "ok" ? s.noticeOk : s.noticeWarn;
  const color = tone === "bad" ? s.error : tone === "ok" ? s.success : s.warning;
  return (
    <View style={[s.notice, style]}>
      {title ? <Text style={s.noticeTitle}>{title}</Text> : null}
      {text ? <Text style={color}>{text}</Text> : null}
      {children}
    </View>
  );
}

function CardWarning({
  selection,
  evaluation,
  title,
  onToggleOriginalAsset,
  disabled,
  s,
}: {
  selection: CanvasHandoffSelection;
  evaluation: CanvasHandoffCardEvaluation | null | undefined;
  title: string;
  onToggleOriginalAsset: (assetId: string) => void;
  disabled: boolean;
  s: ReturnType<typeof stylesFor>;
}) {
  if (!evaluation) return null;
  if (evaluation.state === "broken" || evaluation.state === "invalid") {
    return (
      <Notice
        tone="bad"
        text={evaluation.message ?? "原稿不完整或素材异常，请修复素材或换版。"}
        s={s}
      />
    );
  }
  const originals = evaluation.originalImages;
  const picked = selection.originalAssetIds.length > 0;
  const overLimit = evaluation.state === "over_limit";
  if (!overLimit && !(picked && originals.length > 0)) return null;
  const noticeText = overLimit
    ? (evaluation.message ??
      `原稿「${title}」v${selection.version} 内联后超过 2 MiB，请选择合规原图（每张 ≤ 8 MiB）或换版。`)
    : "已改选合规原图，不含交互稿；可继续调整选择，或取消勾选全部原图改交 HTML。";
  return (
    <View style={{ gap: 6 }}>
      <Notice
        tone="warn"
        title={picked ? "仅交原图，不含交互稿" : "原稿超过 2 MiB"}
        text={noticeText}
        s={s}
      >
        {originals.map((image) => {
          const checked = selection.originalAssetIds.includes(image.assetId);
          const label = `${image.filename}${image.byteLength !== undefined ? ` · ${formatHandoffMiB(image.byteLength)}` : ""}${image.reason ? ` · ${image.reason}` : ""}`;
          return (
            <Checkbox
              key={image.assetId}
              label={label}
              checked={checked}
              disabled={disabled || !image.eligible}
              accessibilityLabel={`选择原图 ${image.filename}`}
              onPress={() => onToggleOriginalAsset(image.assetId)}
              s={s}
            />
          );
        })}
      </Notice>
    </View>
  );
}

export function HandoffSection({
  theme,
  compact,
  source,
  sourceUnavailableReason,
  focusLabel,
  focusChanged,
  switchConfirmOpen,
  pendingLaunch,
  selections,
  evaluations,
  preflight,
  preflightLoading,
  preflightProblem,
  preflightProblemState,
  staleMessage,
  attachEnabled,
  onOpenPicker,
  onRemove,
  onToggleNotes,
  onToggleOriginalAsset,
  onRecheck,
  onRequestSwitchSource,
  onConfirmSwitchSource,
  onDismissSwitchSource,
  onReplaceLaunch,
  onKeepOriginal,
}: {
  theme: HandoffTheme;
  compact: boolean;
  source: CanvasHandoffLaunchSource | null;
  sourceUnavailableReason: string;
  focusLabel: string | null;
  focusChanged: boolean;
  switchConfirmOpen: boolean;
  pendingLaunch: CanvasHandoffLaunchDraft | null;
  selections: CanvasHandoffSelection[];
  evaluations: Record<string, CanvasHandoffCardEvaluation>;
  preflight: HandoffPreflightReady | null;
  preflightLoading: boolean;
  preflightProblem: string;
  preflightProblemState: string;
  staleMessage: string;
  attachEnabled: boolean;
  onOpenPicker: () => void;
  onRemove: (cardId: string) => void;
  onToggleNotes: (cardId: string) => void;
  onToggleOriginalAsset: (cardId: string, assetId: string) => void;
  onRecheck: () => void;
  onRequestSwitchSource: () => void;
  onConfirmSwitchSource: () => void;
  onDismissSwitchSource: () => void;
  onReplaceLaunch: () => void;
  onKeepOriginal: () => void;
}) {
  const s = stylesFor(theme, compact);
  const hasSelections = selections.length > 0;
  const connectedProblem =
    preflightProblemState === "missing_token" ||
    preflightProblemState === "unauthorized" ||
    preflightProblemState === "forbidden" ||
    preflightProblemState === "unavailable" ||
    preflightProblemState === "site_changed";
  return (
    <View style={s.section}>
      <View style={s.row}>
        <Text style={s.heading}>随任务附上画布</Text>
        {source ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={hasSelections ? "调整选择" : "选择画布"}
            accessibilityState={{ disabled: attachEnabled }}
            disabled={attachEnabled}
            onPress={onOpenPicker}
            style={attachEnabled ? s.chipDisabled : null}
          >
            <Text style={s.link}>{hasSelections ? "调整选择" : "选择画布"}</Text>
          </Pressable>
        ) : null}
      </View>

      {source ? (
        <Text style={s.meta}>来源 · {formatHandoffSourceLabel(source)}</Text>
      ) : (
        <Notice
          tone="warn"
          text={`${sourceUnavailableReason || "无法确认来源对话。"}仍可建单；要带稿，请从原对话打开。`}
          s={s}
        />
      )}

      {source && focusChanged ? (
        <Notice tone="warn" text={focusLabel ? "已切换对话，仍保留原来源。" : "当前聚焦不是可用的普通对话，仍保留原来源。"} s={s}>
          {focusLabel ? (
            switchConfirmOpen ? (
              <View style={{ gap: 6 }}>
                <Text style={s.hint}>
                  切换选稿来源？将解除当前画布及批注选择，改从「{focusLabel}」选稿。任务表单保留。
                </Text>
                <View style={s.buttonRow}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="取消切换来源"
                    onPress={onDismissSwitchSource}
                    style={s.secondaryButton}
                  >
                    <Text style={s.secondaryButtonText}>取消</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="解除并切换来源"
                    onPress={onConfirmSwitchSource}
                    style={s.button}
                  >
                    <Text style={s.buttonText}>解除并切换</Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="解除选择并换来源"
                onPress={onRequestSwitchSource}
              >
                <Text style={s.link}>解除选择并换来源</Text>
              </Pressable>
            )
          ) : null}
        </Notice>
      ) : null}

      {pendingLaunch ? (
        <Notice
          tone="warn"
          text={`面板已有草稿。换为「${pendingLaunch.card.title}」v${pendingLaunch.card.version}？保留表单，清除原选稿及批注勾选。`}
          s={s}
        >
          <View style={s.buttonRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="换成此稿"
              onPress={onReplaceLaunch}
              style={s.button}
            >
              <Text style={s.buttonText}>换成此稿</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="保留原稿"
              onPress={onKeepOriginal}
              style={s.secondaryButton}
            >
              <Text style={s.secondaryButtonText}>保留原稿</Text>
            </Pressable>
          </View>
        </Notice>
      ) : null}

      {attachEnabled && source ? (
        <Text style={s.hint}>已选关联会话。取消关联后才能附上画布。</Text>
      ) : null}

      {!hasSelections && source ? (
        <Text style={s.hint}>尚未选择，不上传任何画布或意见。</Text>
      ) : null}

      {preflightLoading && hasSelections ? (
        <Text style={s.hint}>正在核对所选版本…</Text>
      ) : null}

      {preflightProblem ? (
        <Notice
          tone={connectedProblem ? "warn" : "bad"}
          text={preflightProblem}
          s={s}
        >
          {connectedProblem ? (
            <Text style={s.hint}>本地画布与批注不受影响，仅本次交接需要 Folio 连接。</Text>
          ) : null}
        </Notice>
      ) : null}

      {selections.map((selection) => {
        const evaluation = evaluations[selection.cardId] ?? null;
        const title = evaluation?.title ?? selection.cardId;
        const base = `${selection.cardId}-v${selection.version}`;
        const notesCount = evaluation?.openNoteCount ?? 0;
        const notesChecked = effectiveHandoffNotes(selection, evaluation);
        const block = preflight ? resolveHandoffCardBlock(selection, evaluation) : { blocked: false, message: "" };
        const plannedFiles = preflight?.files.filter(
          (file) => file.cardId === selection.cardId && file.version === selection.version,
        ) ?? [];
        const planSummary = plannedFiles.length
          ? plannedFiles.map((file) => file.filename).join("、")
          : base;
        let detail = "";
        if (!evaluation) {
          detail = "正在核对…";
        } else if (selection.originalAssetIds.length > 0) {
          detail = `${selection.originalAssetIds.length} 张原图（不含交互稿）`;
        } else if (evaluation.state === "broken" || evaluation.state === "invalid") {
          detail = "原稿不完整";
        } else {
          const size =
            evaluation.htmlByteLength !== undefined
              ? ` · ${formatHandoffMiB(evaluation.htmlByteLength)}`
              : "";
          const images =
            evaluation.imageCount !== undefined ? ` · 内含 ${evaluation.imageCount} 张图` : "";
          detail = `HTML${size}${images}`;
        }
        return (
          <View key={selection.cardId} style={s.card}>
            <View style={s.row}>
              <Text style={s.cardTitle}>
                {title}　v{selection.version}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`移除画布 ${title} v${selection.version}`}
                onPress={() => onRemove(selection.cardId)}
              >
                <Text style={s.linkMuted}>移除</Text>
              </Pressable>
            </View>
            <Text style={s.hint}>
              {detail}
              {selection.originalAssetIds.length === 0 && evaluation && evaluation.state === "ready"
                ? `　${planSummary}`
                : ""}
            </Text>
            <CardWarning
              selection={selection}
              evaluation={evaluation}
              title={title}
              disabled={attachEnabled}
              onToggleOriginalAsset={(assetId) => onToggleOriginalAsset(selection.cardId, assetId)}
              s={s}
            />
            <View style={s.row}>
              <Checkbox
                label={`附上 v${selection.version} 未解决批注（${notesCount}）`}
                checked={notesChecked}
                disabled={attachEnabled || !evaluation || notesCount === 0}
                accessibilityLabel={`附上 v${selection.version} 未解决批注`}
                onPress={() => onToggleNotes(selection.cardId)}
                s={s}
              />
            </View>
            {notesChecked ? (
              <Text style={s.hint}>{base}.txt · 仅作参考，不是审批</Text>
            ) : null}
            {preflight && block.blocked ? <Text style={s.warning}>{block.message}</Text> : null}
          </View>
        );
      })}

      {hasSelections ? <Text style={s.hint}>仅交这次选定的版本，后续修改不会同步。</Text> : null}

      {staleMessage ? (
        <Notice tone="warn" text={staleMessage} s={s}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重新核对"
            onPress={onRecheck}
          >
            <Text style={s.link}>重新核对</Text>
          </Pressable>
        </Notice>
      ) : null}
    </View>
  );
}

export function HandoffPickerView({
  theme,
  compact,
  source,
  candidatesState,
  candidates,
  candidatesMessage,
  edits,
  evaluations,
  preflightLoading,
  pickerProblem,
  onToggleCard,
  onSelectVersion,
  onToggleNotes,
  onToggleOriginalAsset,
  onCancel,
  onApply,
  onRetryCandidates,
}: {
  theme: HandoffTheme;
  compact: boolean;
  source: CanvasHandoffLaunchSource | null;
  candidatesState: "loading" | "ready" | "problem";
  candidates: CanvasHandoffCandidateCard[];
  candidatesMessage: string;
  edits: CanvasHandoffSelection[];
  evaluations: Record<string, CanvasHandoffCardEvaluation>;
  preflightLoading: boolean;
  pickerProblem: string;
  onToggleCard: (card: CanvasHandoffCandidateCard, checked: boolean) => void;
  onSelectVersion: (cardId: string, version: number) => void;
  onToggleNotes: (cardId: string) => void;
  onToggleOriginalAsset: (cardId: string, assetId: string) => void;
  onCancel: () => void;
  onApply: () => void;
  onRetryCandidates: () => void;
}) {
  const s = stylesFor(theme, compact);
  const editByCard: Record<string, CanvasHandoffSelection> = {};
  for (const edit of edits) editByCard[edit.cardId] = edit;
  const blocked = edits.some(
    (edit) => resolveHandoffCardBlock(edit, evaluations[edit.cardId]).blocked,
  );
  const applyDisabled =
    edits.length > 0 &&
    (blocked ||
      preflightLoading ||
      pickerProblem.trim() !== "" ||
      candidatesState !== "ready");
  const label = edits.length > 0 ? `确认选取 ${edits.length} 张画布` : "不附带画布";
  return (
    <View style={s.root}>
      <View style={s.pickerHeader}>
        <Text style={s.title}>选择画布</Text>
        {source ? <Text style={s.meta}>来源 · {formatHandoffSourceLabel(source)}</Text> : null}
      </View>

      {candidatesState === "loading" ? <Text style={s.hint}>正在读取来源对话的画布…</Text> : null}
      {candidatesState === "problem" ? (
        <Notice tone={candidatesMessage ? "warn" : "bad"} text={candidatesMessage || "无法读取来源对话的画布。"} s={s}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重试读取画布"
            onPress={onRetryCandidates}
          >
            <Text style={s.link}>重试</Text>
          </Pressable>
        </Notice>
      ) : null}
      {candidatesState === "ready" && candidates.length === 0 ? (
        <Notice
          tone="warn"
          text="来源对话还没有画布。可先建任务，或回对话创建画布。"
          s={s}
        />
      ) : null}

      {candidatesState === "ready"
        ? candidates.map((card) => {
            const edit = editByCard[card.cardId];
            const versionInfo =
              edit ? card.versions.find((version) => version.version === edit.version) : undefined;
            const evaluation = edit ? evaluations[card.cardId] ?? null : null;
            const notesCount = evaluation?.openNoteCount ?? versionInfo?.openAnnotationCount ?? 0;
            return (
              <View key={card.cardId} style={s.card}>
                <View style={s.row}>
                  <Checkbox
                    label={card.title}
                    checked={Boolean(edit)}
                    accessibilityLabel={`选择画布 ${card.title}`}
                    onPress={() => onToggleCard(card, !edit)}
                    s={s}
                  />
                  <Text style={s.hint}>最新 v{card.latestVersion}</Text>
                </View>
                {edit ? (
                  <View style={{ gap: 8 }}>
                    <View style={s.chips}>
                      {card.versions.map((version) => {
                        const selected = edit.version === version.version;
                        return (
                          <Pressable
                            key={version.version}
                            accessibilityRole="button"
                            accessibilityLabel={`版本 v${version.version}`}
                            accessibilityState={{ selected }}
                            onPress={() => onSelectVersion(card.cardId, version.version)}
                            style={[s.chip, selected ? s.chipOn : null]}
                          >
                            <Text style={selected ? s.chipOnText : s.chipText}>
                              v{version.version}
                              {version.version === card.latestVersion ? " · 最新" : ""}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                    <Text style={s.hint}>
                      {card.cardId}-v{edit.version}.html
                      {versionInfo?.byteLength !== undefined
                        ? ` · ${formatHandoffMiB(versionInfo.byteLength)}`
                        : ""}
                      {versionInfo ? ` · ${versionInfo.imageCount} 张图` : ""}
                      {` · ${notesCount} 条未解决意见`}
                    </Text>
                    {preflightLoading && !evaluation ? (
                      <Text style={s.hint}>正在核对…</Text>
                    ) : null}
                    <CardWarning
                      selection={edit}
                      evaluation={evaluation}
                      title={card.title}
                      disabled={false}
                      onToggleOriginalAsset={(assetId) =>
                        onToggleOriginalAsset(card.cardId, assetId)
                      }
                      s={s}
                    />
                    <Checkbox
                      label={`附上 v${edit.version} 未解决批注（${notesCount}）`}
                      checked={effectiveHandoffNotes(edit, evaluation)}
                      disabled={!evaluation || notesCount === 0}
                      accessibilityLabel={`附上 v${edit.version} 未解决批注`}
                      onPress={() => onToggleNotes(card.cardId)}
                      s={s}
                    />
                    {effectiveHandoffNotes(edit, evaluation) ? (
                      <Text style={s.hint}>
                        {card.cardId}-v{edit.version}.txt · 仅作参考，不是审批
                      </Text>
                    ) : null}
                    {evaluation ? (
                      (() => {
                        const block = resolveHandoffCardBlock(edit, evaluation);
                        return block.blocked ? <Text style={s.warning}>{block.message}</Text> : null;
                      })()
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })
        : null}

      {pickerProblem ? (
        <Notice tone="warn" text={pickerProblem} s={s} />
      ) : null}

      <Text style={s.hint}>每张画布只选一版。HTML 内联后最多 2 MiB；批注另存为纯文本。</Text>

      <View style={s.footerRow}>
        <View style={s.buttonRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="取消选择画布"
            onPress={onCancel}
            style={s.secondaryButton}
          >
            <Text style={s.secondaryButtonText}>取消</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="确认选取画布"
            accessibilityState={{ disabled: applyDisabled }}
            disabled={applyDisabled}
            onPress={onApply}
            style={[s.button, applyDisabled ? s.buttonDisabled : null]}
          >
            <Text style={s.buttonText}>{label}</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

function FileStatusBadge({
  file,
  s,
}: {
  file: CanvasHandoffFileReceipt;
  s: ReturnType<typeof stylesFor>;
}) {
  const tone = handoffFileStatusTone(file.status);
  return (
    <View style={s.badge}>
      <Text style={[s.badgeText, { color: s.toneColor(tone) }]}>
        {handoffFileStatusLabel(file.status)}
      </Text>
    </View>
  );
}

function fileKindLabel(kind: CanvasHandoffFileReceipt["kind"]): string {
  switch (kind) {
    case "html":
      return "自包含 HTML";
    case "original_image":
      return "原图（不含交互稿）";
    case "notes":
      return "未解决批注清单（纯文本）";
  }
}

function ToneText({
  label,
  tone,
  s,
}: {
  label: string;
  tone: Tone;
  s: ReturnType<typeof stylesFor>;
}) {
  return <Text style={[s.label, { color: s.toneColor(tone) }]}>{label}</Text>;
}

export function HandoffBusyView({
  theme,
  compact,
  label,
}: {
  theme: HandoffTheme;
  compact: boolean;
  label: string;
}) {
  const s = stylesFor(theme, compact);
  return (
    <View style={s.busyWrap}>
      <Text style={s.title}>{label}</Text>
      <Text style={s.hint}>正在处理，勿重复提交。</Text>
    </View>
  );
}

export function HandoffRecoveryView({
  theme,
  compact,
  message,
  canReturnToForm,
  onCheck,
  onReturnToForm,
}: {
  theme: HandoffTheme;
  compact: boolean;
  message: string;
  canReturnToForm: boolean;
  onCheck: () => void;
  onReturnToForm: () => void;
}) {
  const s = stylesFor(theme, compact);
  return (
    <View style={s.root}>
      <View style={s.row}>
        <Text style={[s.stamp, { color: s.toneColor("warn") }]}>建单待核对</Text>
      </View>
      <Text style={s.hint}>
        上次提交的回执状态未知。不会自动重发，也不会重建任务；先读取已提交的交接记录。
      </Text>
      {message ? <Notice tone="warn" text={message} s={s} /> : null}
      <View style={s.buttonRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="核对提交记录"
          onPress={onCheck}
          style={s.button}
        >
          <Text style={s.buttonText}>核对提交记录</Text>
        </Pressable>
        {canReturnToForm ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="返回新建任务"
            onPress={onReturnToForm}
            style={s.secondaryButton}
          >
            <Text style={s.secondaryButtonText}>返回新建任务</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

export function HandoffResultView({
  theme,
  compact,
  operation,
  errorMessage,
  abandonConfirmOpen,
  onRetryUploads,
  onRetryStart,
  onReconcile,
  onStartNew,
  onRequestAbandon,
  onConfirmAbandon,
  onCancelAbandon,
  onOpenTask,
}: {
  theme: HandoffTheme;
  compact: boolean;
  operation: CanvasHandoffOperation;
  errorMessage?: string;
  abandonConfirmOpen: boolean;
  onRetryUploads: () => void;
  onRetryStart: () => void;
  onReconcile: () => void;
  onStartNew: () => void;
  onRequestAbandon: () => void;
  onConfirmAbandon: () => void;
  onCancelAbandon: () => void;
  onOpenTask: (url: string) => void;
}) {
  const s = stylesFor(theme, compact);
  const headline = handoffOperationHeadline(operation);
  const counts = handoffFileCounts(operation.files);
  const resendCount = counts.failed + counts.pending;
  const notices = handoffOperationNotices(operation);
  const startStatus = handoffOperationStartStatus(operation);
  const wakeStatus = handoffOperationWakeStatus(operation);
  const canRetryUploads = handoffOperationCanRetryUploads(operation);
  const canReconcile = handoffOperationCanReconcile(operation);
  const refreshLabel = operation.createState === "creating" || operation.startState === "starting" ? "核对提交记录" : "核对原任务附件";
  const canRetryStart = handoffOperationCanRetryStart(operation);
  const canStart = handoffOperationCanStart(operation);
  const canStartNew = handoffOperationCanStartNew(operation);
  const canAbandon = handoffOperationCanAbandon(operation);
  const startState: string = operation.startState;
  const startDetail =
    operation.startMessage?.trim() ||
    (startState === "observed"
      ? "从原单观察到流程已绑定或运行；未收到启动回执。"
      : startState === "forbidden"
        ? "当前令牌缺少启动权限，无法启动流程。"
        : startState === "unknown"
          ? "启动回执丢失。请打开原任务核对，不会自动重发。"
          : "");
  const showStartDetail =
    Boolean(startDetail) &&
    (startState === "failed" ||
      startState === "observed" ||
      startState === "forbidden" ||
      startState === "unknown");
  const timelineMessage = operation.timelineMessage?.trim() ?? "";
  const timelineWarn = /失败|未写入|待核对|错误|error/i.test(timelineMessage);
  const resendText =
    counts.failed > 0 && counts.pending > 0
      ? `仅补传 ${resendCount} 件（${counts.failed} 失败、${counts.pending} 待上传）至原任务`
      : counts.failed > 0
        ? `仅补传 ${counts.failed} 件失败项至原任务`
        : `补传 ${counts.pending} 件待上传项至原任务`;
  const resendLabel = counts.pending > 0 ? "仅补传待发送项" : "仅补传失败项";
  const sourceLabel = `${operation.source.agentTitle?.trim() || operation.source.agentId} · ${operation.source.workspaceName?.trim() || operation.source.workspaceId}`;
  const targetLabel = `${operation.site.displayUrl}${operation.site.projectName ? ` / ${operation.site.projectName}` : ""}`;
  return (
    <View style={s.root}>
      <View style={s.row}>
        <Text style={[s.stamp, { color: s.toneColor(headline.tone) }]}>{headline.label}</Text>
        {operation.taskId ? <Text style={s.mono}>{operation.taskId}</Text> : null}
      </View>
      <Text style={s.title}>{operation.title}</Text>
      <Text style={s.meta}>
        {targetLabel} · 来源：{sourceLabel}
      </Text>
      <View style={s.card}>
        <View style={s.row}>
          <Text style={s.heading}>任务附件</Text>
          <Text style={s.hint}>
            {counts.uploaded} / {counts.total} 已入库
          </Text>
        </View>
        {operation.files.length === 0 ? (
          <Text style={s.hint}>未附带画布</Text>
        ) : (
          operation.files.map((file, index) => (
            <View
              key={`${file.cardId}-${file.version}-${file.kind}-${file.filename}-${index}`}
              style={s.row}
            >
              <View style={{ flexShrink: 1, gap: 2 }}>
                <Text style={s.cardTitle}>{file.filename}</Text>
                <Text style={s.hint}>
                  {formatHandoffMiB(file.byteLength)} · {fileKindLabel(file.kind)}
                  {file.message ? ` · ${file.message}` : ""}
                </Text>
              </View>
              <FileStatusBadge file={file} s={s} />
            </View>
          ))
        )}
        {notices.map((notice, index) => (
          <Notice key={index} tone={notice.tone} text={notice.text} s={s} />
        ))}
        {errorMessage ? <Notice tone="bad" text={errorMessage} s={s} /> : null}
      </View>

      <View style={s.card}>
        <View style={s.row}>
          <Text style={s.label}>流程启动</Text>
          <ToneText label={startStatus.label} tone={startStatus.tone} s={s} />
        </View>
        <View style={s.row}>
          <Text style={s.label}>完成提醒</Text>
          <ToneText label={wakeStatus.label} tone={wakeStatus.tone} s={s} />
        </View>
        <View style={s.row}>
          <Text style={s.label}>来源时间线</Text>
          <Text style={timelineWarn ? s.warning : s.hint}>
            {timelineMessage || "未记录"}
          </Text>
        </View>
        {showStartDetail ? <Text style={s.hint}>{startDetail}</Text> : null}
      </View>

      {abandonConfirmOpen ? (
        <Notice tone="warn" text="放弃后不会删除原站任务，仅释放本地待核对记录。若已建单，请到原站核对。" s={s}>
          <View style={s.buttonRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="取消放弃"
              onPress={onCancelAbandon}
              style={s.secondaryButton}
            >
              <Text style={s.secondaryButtonText}>取消</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="确认放弃交接记录"
              onPress={onConfirmAbandon}
              style={s.button}
            >
              <Text style={s.buttonText}>确认放弃</Text>
            </Pressable>
          </View>
        </Notice>
      ) : null}

      <View style={s.buttonRow}>
        {canRetryUploads ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={resendLabel}
            onPress={onRetryUploads}
            style={s.button}
          >
            <Text style={s.buttonText}>{resendText}</Text>
          </Pressable>
        ) : null}
        {canRetryStart ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="仅重试启动"
            onPress={onRetryStart}
            style={s.button}
          >
            <Text style={s.buttonText}>仅重试启动</Text>
          </Pressable>
        ) : null}
        {canStart ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="启动原任务"
            onPress={onRetryStart}
            style={s.button}
          >
            <Text style={s.buttonText}>启动原任务</Text>
          </Pressable>
        ) : null}
        {canReconcile ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={refreshLabel}
            onPress={onReconcile}
            style={s.button}
          >
            <Text style={s.buttonText}>{refreshLabel}</Text>
          </Pressable>
        ) : null}
        {operation.taskUrl ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="打开原任务"
            onPress={() => onOpenTask(operation.taskUrl!)}
            style={
              canRetryUploads || canRetryStart || canStart || canReconcile
                ? s.secondaryButton
                : s.button
            }
          >
            <Text
              style={
                canRetryUploads || canRetryStart || canStart || canReconcile
                  ? s.secondaryButtonText
                  : s.buttonText
              }
            >
              {counts.unknown > 0 ? "打开原任务核对附件" : "打开任务"}
            </Text>
          </Pressable>
        ) : null}
        {operation.createState === "create_unknown" && operation.site.displayUrl ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="到原站看板核对"
            onPress={() => onOpenTask(operation.site.displayUrl)}
            style={s.button}
          >
            <Text style={s.buttonText}>到原站看板核对</Text>
          </Pressable>
        ) : null}
        {canAbandon && !abandonConfirmOpen ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="放弃交接记录"
            onPress={onRequestAbandon}
            style={s.secondaryButton}
          >
            <Text style={s.secondaryButtonText}>放弃记录</Text>
          </Pressable>
        ) : null}
        {canStartNew ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="新建下一个任务"
            onPress={onStartNew}
            style={s.button}
          >
            <Text style={s.buttonText}>新建下一个任务</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
