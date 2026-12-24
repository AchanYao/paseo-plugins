import {
  type PluginWorkspacePanelProps,
  useAgent,
  useAgents,
  useRpc,
  useWorkspace,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  type FolioAttachMode,
  type FolioCreatePanelParams,
  type FolioTaskCard,
  folioCreateMetaRpc,
  folioCreateTaskRpc,
} from "../shared/contract.js";
import { pickAttachFields, resolveDefaultProject, taskCardData } from "../shared/create.js";
import { hasFolioStageLabel } from "../shared/wake.js";
import {
  ATTACH_MODE_OPTIONS,
  buildCreateAttachPayload,
  resolveAttachTargetState,
  resolveSelectedTemplateStages,
  shortAgentId,
  validateAttachDraft,
} from "./attach-logic.js";
import {
  formatSelectionSourceBanner,
  selectionDraftStore,
  selectionSourceFields,
  type FolioSelectionSource,
} from "./chat-selection.js";
import {
  findConversationAgentId,
  isAgentEligibleForWake,
  panelSourceFields,
  PRIORITY_OPTIONS,
  resolveCreateSelection,
  resolvePanelWakeOnComplete,
  validateCreateDraft,
} from "./create-logic.js";
import {
  resolveEffectiveConversation,
  resolveSelectionDraftTransition,
} from "./create-panel-state.js";
import { FolioTaskCardView } from "./task-card.js";

function AttachCandidateChip({
  agentId,
  isCurrent,
  selected,
  onPress,
  styles,
}: {
  agentId: string;
  isCurrent: boolean;
  selected: boolean;
  onPress: () => void;
  styles: {
    chip: object;
    chipOn: object;
    chipText: object;
    chipOnText: object;
  };
}) {
  const title = useAgent(agentId, (agent) => agent.title);
  const labelBase = (title ?? "").trim() || shortAgentId(agentId);
  const label = isCurrent ? `${labelBase}（当前对话）` : labelBase;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`关联会话 ${label}`}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={[styles.chip, selected ? styles.chipOn : null]}
    >
      <Text numberOfLines={1} style={selected ? styles.chipOnText : styles.chipText}>
        {label}
      </Text>
    </Pressable>
  );
}

export function FolioCreatePanel({
  workspaceId,
  theme,
  layout,
  host,
  params,
  revision,
}: PluginWorkspacePanelProps<FolioCreatePanelParams>) {
  const loadMeta = useRpc(folioCreateMetaRpc);
  const createTask = useRpc(folioCreateTaskRpc);
  const queryClient = useQueryClient();
  const workspace = useWorkspace(workspaceId);
  const workspacePath = workspace?.directory ?? "";
  const layoutAgentId = useWorkspaceLayout(workspaceId, (state) => findConversationAgentId(state));
  const agentRefs = useAgents({
    where: (agent) => agent.workspaceId === workspaceId && !agent.background,
    orderBy: ["updatedAt", "desc"] as const,
  });
  const attachCandidateRefs = useAgents({
    where: (agent) => agent.workspaceId === workspaceId && !agent.background && !hasFolioStageLabel(agent.labels),
    orderBy: ["updatedAt", "desc"] as const,
  });
  const workspaceConversationAgentId = layoutAgentId ?? agentRefs[0]?.id ?? null;
  const workspaceConversationAgent = useAgent(workspaceConversationAgentId ?? "");

  const metaQuery = useQuery({
    queryKey: ["folio", "create-meta"],
    queryFn: () => loadMeta({}),
    retry: false,
  });

  const [seenRevision, setSeenRevision] = useState(revision);
  const [projectId, setProjectId] = useState(params?.projectId ?? "");
  const [templateChoice, setTemplateChoice] = useState<string | null>(
    params?.templateId !== undefined ? params.templateId : null,
  );
  const [activeDraftId, setActiveDraftId] = useState<string | null>(
    () => resolveSelectionDraftTransition({ params, store: selectionDraftStore }).mode === "apply-draft"
      ? (params?.draftId ?? null)
      : null,
  );
  const [lockedSelection, setLockedSelection] = useState<FolioSelectionSource | null>(() => {
    const initial = resolveSelectionDraftTransition({ params, store: selectionDraftStore });
    return initial.mode === "apply-draft" ? initial.draft.source : null;
  });
  const [title, setTitle] = useState(() => {
    const initial = resolveSelectionDraftTransition({ params, store: selectionDraftStore });
    return initial.mode === "apply-draft" ? initial.draft.title : "";
  });
  const [description, setDescription] = useState(() => {
    const initial = resolveSelectionDraftTransition({ params, store: selectionDraftStore });
    return initial.mode === "apply-draft" ? initial.draft.description : "";
  });
  const [acceptanceCriteria, setAcceptanceCriteria] = useState("");
  const [priority, setPriority] = useState("");
  const [autoStart, setAutoStart] = useState(true);
  const [wakeChoice, setWakeChoice] = useState<boolean | null>(null);
  const [attachEnabledDraft, setAttachEnabledDraft] = useState(false);
  const [attachAgentIdDraft, setAttachAgentIdDraft] = useState("");
  const [attachManualAgentId, setAttachManualAgentId] = useState("");
  const [attachStageIdDraft, setAttachStageIdDraft] = useState("");
  const [attachMode, setAttachMode] = useState<FolioAttachMode>("deliver");
  const [attachSummary, setAttachSummary] = useState("");
  const [saving, setSaving] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [created, setCreated] = useState<FolioTaskCard | null>(null);
  const [timelineWarning, setTimelineWarning] = useState("");

  if (revision !== seenRevision) {
    const transition = resolveSelectionDraftTransition({ params, store: selectionDraftStore });
    setSeenRevision(revision);
    setProjectId(transition.projectId);
    setTemplateChoice(transition.templateChoice);
    if (transition.mode === "apply-draft") {
      setActiveDraftId(transition.draft.draftId);
      setLockedSelection(transition.draft.source);
      setTitle(transition.draft.title);
      setDescription(transition.draft.description);
      setCreated(null);
      setSubmitError("");
      setTimelineWarning("");
      setWakeChoice(null);
      setAttachAgentIdDraft("");
    } else {
      setActiveDraftId(null);
      setLockedSelection(null);
    }
  }

  const lockedAgent = useAgent(lockedSelection?.agentId ?? "");
  const effectiveConversation = resolveEffectiveConversation({
    lockedSelection,
    lockedAgent,
    workspaceConversationAgentId,
    workspaceConversationAgent,
  });
  const conversationAgentId = effectiveConversation.agentId;
  const conversationAgent = effectiveConversation.agentForEligibility;

  const lastConversationIdRef = useRef<string | null>(conversationAgentId);
  useEffect(() => {
    setWakeChoice(null);
    if (conversationAgentId && lastConversationIdRef.current !== conversationAgentId) {
      lastConversationIdRef.current = conversationAgentId;
      setAttachAgentIdDraft("");
    }
  }, [conversationAgentId]);

  const clearLockedSelection = () => {
    if (activeDraftId) {
      selectionDraftStore.consume(activeDraftId);
    }
    setActiveDraftId(null);
    setLockedSelection(null);
    setWakeChoice(null);
    setAttachAgentIdDraft("");
  };

  const styles = useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      content: { padding: layout.compact ? 12 : 16, gap: layout.compact ? 10 : 12, paddingBottom: 28 },
      title: { color: theme.colors.foreground, fontSize: layout.compact ? 18 : 20, fontWeight: "600" as const },
      hint: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 },
      label: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
      field: {
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface2,
        paddingHorizontal: 12,
        paddingVertical: layout.compact ? 8 : 10,
        borderRadius: 8,
        fontSize: 14,
      },
      multiline: { minHeight: layout.compact ? 64 : 76 },
      chips: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
      chip: {
        maxWidth: "100%" as const,
        paddingVertical: 6,
        paddingHorizontal: 12,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
      },
      chipOn: { backgroundColor: theme.colors.accent },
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
      button: {
        alignSelf: "flex-start" as const,
        paddingVertical: 9,
        paddingHorizontal: 16,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      secondary: { backgroundColor: theme.colors.surface2 },
      buttonText: { color: theme.colors.accentForeground, fontSize: 14, fontWeight: "600" as const },
      secondaryText: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600" as const },
      error: { color: theme.colors.statusDanger, fontSize: 13, lineHeight: 19 },
      warning: { color: theme.colors.statusWarning, fontSize: 13, lineHeight: 19 },
      attachCard: {
        gap: layout.compact ? 8 : 10,
        padding: layout.compact ? 10 : 12,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      selectionBanner: {
        flexDirection: layout.compact ? ("column" as const) : ("row" as const),
        alignItems: layout.compact ? ("flex-start" as const) : ("center" as const),
        justifyContent: "space-between" as const,
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      selectionBannerBody: { flex: 1, minWidth: 0, gap: 2 },
      selectionBannerTitle: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.sm ?? 12,
        fontWeight: "600" as const,
      },
      selectionClearButton: {
        paddingVertical: 5,
        paddingHorizontal: 10,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
      },
      selectionClearText: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.sm ?? 12,
        fontWeight: "600" as const,
      },
    }),
    [theme, layout.compact],
  );

  const meta = metaQuery.data?.meta;
  const readyMeta = meta?.state === "ready" ? meta : null;
  const projects = readyMeta?.projects ?? [];
  const templates = readyMeta?.templates ?? [];
  const selection = resolveCreateSelection({
    projects,
    templates,
    workspacePath,
    projectIdDraft: projectId,
    templateChoiceDraft: templateChoice,
  });
  const selectedProjectId = selection.selectedProjectId;
  const defaultProjectResolution = resolveDefaultProject(projects);
  const defaultTemplateId = selection.defaultTemplateId;
  const templateId = selection.selectedTemplateId;
  const missingPreselectedTemplateId = selection.missingPreselectedTemplateId;

  const supportsAttachSession = readyMeta?.supportsAttachSession === true;
  const templateStages = resolveSelectedTemplateStages({
    projects,
    templates,
    selectedProjectId,
    selectedTemplateId: templateId,
  });
  const conversationEligible = isAgentEligibleForWake(conversationAgent);
  const attachState = resolveAttachTargetState({
    supportsAttachSession,
    templateId,
    templateStages,
    enabledDraft: attachEnabledDraft,
    conversationAgentId,
    conversationAgentEligible: conversationEligible,
    selectedAgentIdDraft: attachAgentIdDraft,
    candidateAgentIds: attachCandidateRefs.map((ref) => ref.id),
    manualAgentIdDraft: attachManualAgentId,
    selectedStageIdDraft: attachStageIdDraft,
  });
  const effectiveAutoStart = attachState.enabled ? true : autoStart;
  const wakeEligible = conversationEligible && !attachState.isSelfAttach;
  const wakeOnComplete = resolvePanelWakeOnComplete({ eligible: wakeEligible, userChoice: wakeChoice });

  const submit = async () => {
    setSubmitError("");
    setCreated(null);
    setTimelineWarning("");
    const parsed = validateCreateDraft({
      title,
      projectId: selectedProjectId,
      description,
      acceptanceCriteria,
      priority,
      templateId,
      autoStart: effectiveAutoStart,
    });
    if (!parsed.ok) {
      setSubmitError(parsed.message);
      return;
    }
    const attachCheck = validateAttachDraft({
      enabled: attachState.enabled,
      supportsAttachSession,
      templateId: parsed.values.templateId,
      effectiveAgentId: attachState.effectiveAgentId,
      effectiveStageId: attachState.effectiveStageId,
      mode: attachMode,
      summary: attachSummary,
    });
    if (!attachCheck.ok) {
      setSubmitError(attachCheck.message);
      return;
    }
    setSaving(true);
    try {
      const response = await createTask({
        title: parsed.values.title,
        projectId: parsed.values.projectId,
        description: parsed.values.description || undefined,
        acceptanceCriteria: parsed.values.acceptanceCriteria || undefined,
        priority: parsed.values.priority || undefined,
        templateId: parsed.values.templateId,
        autoStart: parsed.values.autoStart,
        wakeOnComplete,
        ...(attachState.enabled
          ? {
              attachSession: buildCreateAttachPayload({
                agentId: attachState.effectiveAgentId,
                templateStageId: attachState.effectiveStageId,
                mode: attachMode,
                summary: attachSummary,
              }),
            }
          : {}),
        ...(lockedSelection
          ? selectionSourceFields(lockedSelection, workspace)
          : panelSourceFields({
              host,
              workspace,
              conversationAgentId,
              agentTitle: effectiveConversation.agentTitle,
            })),
      });
      if (response.result.state !== "created") {
        setSubmitError(response.result.message);
        return;
      }
      if (activeDraftId) {
        selectionDraftStore.consume(activeDraftId);
      }
      setActiveDraftId(null);
      setLockedSelection(null);
      setCreated(
        taskCardData({
          task: response.result.task,
          started: response.result.started,
          autoStart: response.result.autoStart,
          startError: response.result.startError,
          folioUrl: response.site.url,
          ...(response.result.wakeRegistered !== undefined ? { wakeEnabled: response.result.wakeRegistered } : {}),
          ...(response.result.wakeNote !== undefined ? { wakeNote: response.result.wakeNote } : {}),
          ...pickAttachFields(response.result),
        }),
      );
      setTimelineWarning(response.result.timelineWarning);
      setTitle("");
      setDescription("");
      setAcceptanceCriteria("");
      setAttachSummary("");
      setAttachManualAgentId("");
      setAttachAgentIdDraft("");
      setAttachEnabledDraft(false);
      void queryClient.invalidateQueries({ queryKey: ["folio", "board"] });
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : "提交失败。");
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.title}>新建 Folio 任务</Text>
      <Text style={styles.hint}>
        提交后会在当前工作区的 Folio 看板刷新，并在相邻对话时间线写入结果卡片（如果当前工作区有打开的对话）。
      </Text>

      {lockedSelection ? (
        <View style={styles.selectionBanner}>
          <View style={styles.selectionBannerBody}>
            <Text style={styles.selectionBannerTitle}>已锁定划词来源</Text>
            <Text numberOfLines={2} style={styles.hint}>
              {formatSelectionSourceBanner(lockedSelection)}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="清除划词来源"
            onPress={clearLockedSelection}
            style={styles.selectionClearButton}
          >
            <Text style={styles.selectionClearText}>清除划词来源</Text>
          </Pressable>
        </View>
      ) : null}

      {metaQuery.isLoading ? <Text style={styles.hint}>正在读取 Folio 项目与模板…</Text> : null}
      {metaQuery.isError ? (
        <Text style={styles.error}>无法读取项目与模板：{String(metaQuery.error)}</Text>
      ) : null}
      {meta && meta.state !== "ready" ? <Text style={styles.error}>{meta.message}</Text> : null}
      {metaQuery.isError || (meta && meta.state !== "ready") ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="重试"
          onPress={() => void metaQuery.refetch()}
          style={[styles.button, styles.secondary]}
        >
          <Text style={styles.secondaryText}>重试</Text>
        </Pressable>
      ) : null}

      {readyMeta ? (
        <>
          <Text style={styles.label}>标题</Text>
          <TextInput
            value={title}
            onChangeText={setTitle}
            placeholder="简洁的任务标题"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={styles.field}
          />

          <Text style={styles.label}>所属项目</Text>
          {projects.length === 0 ? (
            <Text style={styles.warning}>Folio 站点还没有项目，请先在 Folio 创建一个项目。</Text>
          ) : (
            <View style={styles.chips}>
              {projects.map((project) => {
                const selected = project.id === selectedProjectId;
                return (
                  <Pressable
                    key={project.id}
                    accessibilityRole="button"
                    accessibilityLabel={project.name}
                    accessibilityState={{ selected }}
                    onPress={() => {
                      setProjectId(project.id);
                      setTemplateChoice(null);
                    }}
                    style={[styles.chip, selected ? styles.chipOn : null]}
                  >
                    <Text style={selected ? styles.chipOnText : styles.chipText}>
                      {project.name}
                      {project.isDefault ? "（默认）" : ""}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          )}
          {projects.length > 0 && !selectedProjectId && !defaultProjectResolution.ok ? (
            <Text style={styles.warning}>{defaultProjectResolution.message}</Text>
          ) : null}

          <Text style={styles.label}>流程模板</Text>
          {missingPreselectedTemplateId ? (
            <Text style={styles.warning}>
              预选的流程模板（{missingPreselectedTemplateId}）在当前 Folio 站点不存在，请重新选择或检查插件设置。
            </Text>
          ) : null}
          <View style={styles.chips}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="无流程模板"
              accessibilityState={{ selected: templateId === "" }}
              onPress={() => setTemplateChoice("")}
              style={[styles.chip, templateId === "" ? styles.chipOn : null]}
            >
              <Text style={templateId === "" ? styles.chipOnText : styles.chipText}>无流程模板</Text>
            </Pressable>
            {templates.map((template) => {
              const selected = templateId === template.id;
              return (
                <Pressable
                  key={template.id}
                  accessibilityRole="button"
                  accessibilityLabel={template.name}
                  accessibilityState={{ selected }}
                  onPress={() => setTemplateChoice(template.id)}
                  style={[styles.chip, selected ? styles.chipOn : null]}
                >
                  <Text style={selected ? styles.chipOnText : styles.chipText}>
                    {template.name}
                    {template.id === defaultTemplateId ? "（项目默认）" : ""}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <Text style={styles.label}>说明</Text>
          <TextInput
            value={description}
            onChangeText={setDescription}
            placeholder="背景、目标与范围"
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            style={[styles.field, styles.multiline]}
          />

          <Text style={styles.label}>验收标准</Text>
          <TextInput
            value={acceptanceCriteria}
            onChangeText={setAcceptanceCriteria}
            placeholder="可观察的验收标准"
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            style={[styles.field, styles.multiline]}
          />

          <Text style={styles.label}>优先级</Text>
          <View style={styles.chips}>
            {PRIORITY_OPTIONS.map((option) => {
              const selected = priority === option.value;
              return (
                <Pressable
                  key={option.value || "none"}
                  accessibilityRole="button"
                  accessibilityLabel={`优先级 ${option.label}`}
                  accessibilityState={{ selected }}
                  onPress={() => setPriority(option.value)}
                  style={[styles.chip, selected ? styles.chipOn : null]}
                >
                  <Text style={selected ? styles.chipOnText : styles.chipText}>{option.label}</Text>
                </Pressable>
              );
            })}
          </View>

          <View style={styles.attachCard}>
            <Pressable
              accessibilityRole="checkbox"
              accessibilityLabel="关联已有会话到指定阶段"
              accessibilityState={{ checked: attachState.enabled, disabled: !attachState.canEnable }}
              disabled={!attachState.canEnable}
              onPress={() => setAttachEnabledDraft((value) => !value)}
              style={[styles.checkboxRow, !attachState.canEnable ? { opacity: 0.55 } : null]}
            >
              <View style={[styles.checkbox, attachState.enabled ? styles.checkboxOn : null]}>
                {attachState.enabled ? <Text style={styles.checkboxMark}>✓</Text> : null}
              </View>
              <Text style={[styles.chipText, { flexShrink: 1 }]}>关联已有会话到指定阶段</Text>
            </Pressable>
            {!attachState.canEnable ? (
              <Text style={styles.hint}>{attachState.disabledReason}</Text>
            ) : null}

            {attachState.enabled ? (
              <>
                <Text style={styles.label}>目标会话</Text>
                {attachCandidateRefs.length > 0 ? (
                  <View style={styles.chips}>
                    {attachCandidateRefs.map((ref) => {
                      const isCurrent = ref.id === conversationAgentId;
                      const selected =
                        attachManualAgentId.trim() === "" && attachState.effectiveAgentId === ref.id;
                      return (
                        <AttachCandidateChip
                          key={ref.id}
                          agentId={ref.id}
                          isCurrent={isCurrent}
                          selected={selected}
                          onPress={() => {
                            setAttachManualAgentId("");
                            setAttachAgentIdDraft(ref.id);
                          }}
                          styles={styles}
                        />
                      );
                    })}
                  </View>
                ) : (
                  <Text style={styles.hint}>当前工作区没有可选的游离会话，请在下方手动输入会话 ID。</Text>
                )}
                <TextInput
                  value={attachManualAgentId}
                  onChangeText={setAttachManualAgentId}
                  placeholder="可选：手动粘贴其他会话 ID（如跨工作区子代理）"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={styles.field}
                />

                <Text style={styles.label}>目标阶段</Text>
                <View style={styles.chips}>
                  {attachState.eligibleStages.map((stage) => {
                    const selected = attachState.effectiveStageId === stage.id;
                    return (
                      <Pressable
                        key={stage.id}
                        accessibilityRole="button"
                        accessibilityLabel={`目标阶段 ${stage.name}`}
                        accessibilityState={{ selected }}
                        onPress={() => setAttachStageIdDraft(stage.id)}
                        style={[styles.chip, selected ? styles.chipOn : null]}
                      >
                        <Text numberOfLines={1} style={selected ? styles.chipOnText : styles.chipText}>
                          {stage.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                <Text style={styles.hint}>
                  {attachState.skippedCount > 0
                    ? `将自动跳过前 ${attachState.skippedCount} 个阶段，直接接入所选阶段。`
                    : "将直接接入模板的首个可关联阶段。"}
                </Text>

                <Text style={styles.label}>关联模式</Text>
                <View style={styles.chips}>
                  {ATTACH_MODE_OPTIONS.map((option) => {
                    const selected = attachMode === option.value;
                    return (
                      <Pressable
                        key={option.value}
                        accessibilityRole="button"
                        accessibilityLabel={`关联模式 ${option.label}`}
                        accessibilityState={{ selected }}
                        onPress={() => setAttachMode(option.value)}
                        style={[styles.chip, selected ? styles.chipOn : null]}
                      >
                        <Text style={selected ? styles.chipOnText : styles.chipText}>{option.label}</Text>
                      </Pressable>
                    );
                  })}
                </View>
                <Text style={styles.hint}>
                  {ATTACH_MODE_OPTIONS.find((item) => item.value === attachMode)?.hint ?? ""}
                </Text>

                {attachMode === "deliver" ? (
                  <>
                    <Text style={styles.label}>交付摘要（可选）</Text>
                    <TextInput
                      value={attachSummary}
                      onChangeText={setAttachSummary}
                      placeholder="简述该会话已完成的产出与检查结果"
                      placeholderTextColor={theme.colors.foregroundMuted}
                      multiline
                      style={[styles.field, styles.multiline]}
                    />
                  </>
                ) : null}
              </>
            ) : null}
          </View>

          <Pressable
            accessibilityRole="checkbox"
            accessibilityLabel="创建后立即启动流程"
            accessibilityState={{ checked: effectiveAutoStart, disabled: attachState.enabled }}
            disabled={attachState.enabled}
            onPress={() => setAutoStart((value) => !value)}
            style={[styles.checkboxRow, attachState.enabled ? { opacity: 0.55 } : null]}
          >
            <View style={[styles.checkbox, effectiveAutoStart ? styles.checkboxOn : null]}>
              {effectiveAutoStart ? <Text style={styles.checkboxMark}>✓</Text> : null}
            </View>
            <Text style={styles.chipText}>创建后立即启动流程</Text>
          </Pressable>
          {attachState.enabled ? (
            <Text style={styles.hint}>关联已有会话时将自动立即启动流程。</Text>
          ) : null}

          <Pressable
            accessibilityRole="checkbox"
            accessibilityLabel="任务完成后自动唤醒当前对话"
            accessibilityState={{ checked: wakeOnComplete, disabled: !wakeEligible }}
            disabled={!wakeEligible}
            onPress={() => setWakeChoice((current) => !(current ?? true))}
            style={[styles.checkboxRow, !wakeEligible ? { opacity: 0.55 } : null]}
          >
            <View style={[styles.checkbox, wakeOnComplete ? styles.checkboxOn : null]}>
              {wakeOnComplete ? <Text style={styles.checkboxMark}>✓</Text> : null}
            </View>
            <Text style={[styles.chipText, { flexShrink: 1 }]}>任务完成后自动唤醒当前对话</Text>
          </Pressable>
          {attachState.isSelfAttach ? (
            <Text style={styles.hint}>当前会话将直接关联到任务阶段，不再注册游离完成唤醒。</Text>
          ) : !conversationEligible ? (
            <Text style={styles.hint}>
              {effectiveConversation.isLocked
                ? "锁定的划词来源会话不可用或为流程阶段会话，不会注册自动唤醒。"
                : "当前无可用的游离交互式对话（或为流程阶段会话），不会注册自动唤醒。"}
            </Text>
          ) : null}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="创建任务"
            disabled={saving || projects.length === 0}
            onPress={() => void submit()}
            style={[styles.button, saving || projects.length === 0 ? { opacity: 0.5 } : null]}
          >
            <Text style={styles.buttonText}>{saving ? "提交中…" : "创建任务"}</Text>
          </Pressable>
        </>
      ) : null}

      {submitError ? <Text style={styles.error}>{submitError}</Text> : null}
      {created ? <FolioTaskCardView data={created} theme={theme} layout={layout} /> : null}
      {timelineWarning ? <Text style={styles.warning}>{timelineWarning}</Text> : null}
    </ScrollView>
  );
}
