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
import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  type FolioCreatePanelParams,
  type FolioTaskCard,
  folioCreateMetaRpc,
  folioCreateTaskRpc,
} from "../shared/contract.js";
import { taskCardData } from "../shared/create.js";
import {
  findConversationAgentId,
  isAgentEligibleForWake,
  panelSourceFields,
  PRIORITY_OPTIONS,
  resolveCreateSelection,
  resolvePanelWakeOnComplete,
  validateCreateDraft,
} from "./create-logic.js";
import { FolioTaskCardView } from "./task-card.js";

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
  const conversationAgentId = layoutAgentId ?? agentRefs[0]?.id ?? null;
  const conversationAgent = useAgent(conversationAgentId ?? "");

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
  if (revision !== seenRevision) {
    setSeenRevision(revision);
    setProjectId(params?.projectId ?? "");
    setTemplateChoice(params?.templateId !== undefined ? params.templateId : null);
  }
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [acceptanceCriteria, setAcceptanceCriteria] = useState("");
  const [priority, setPriority] = useState("");
  const [autoStart, setAutoStart] = useState(true);
  const [wakeChoice, setWakeChoice] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setWakeChoice(null);
  }, [conversationAgentId]);
  const [submitError, setSubmitError] = useState("");
  const [created, setCreated] = useState<FolioTaskCard | null>(null);
  const [timelineWarning, setTimelineWarning] = useState("");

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
  const defaultTemplateId = selection.defaultTemplateId;
  const templateId = selection.selectedTemplateId;
  const missingPreselectedTemplateId = selection.missingPreselectedTemplateId;

  const wakeEligible = isAgentEligibleForWake(conversationAgent);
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
      autoStart,
    });
    if (!parsed.ok) {
      setSubmitError(parsed.message);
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
        ...panelSourceFields({
          host,
          workspace,
          conversationAgentId,
          agentTitle: conversationAgent?.title,
        }),
      });
      if (response.result.state !== "created") {
        setSubmitError(response.result.message);
        return;
      }
      setCreated(
        taskCardData({
          task: response.result.task,
          started: response.result.started,
          autoStart: response.result.autoStart,
          startError: response.result.startError,
          folioUrl: response.site.url,
          ...(response.result.wakeRegistered !== undefined ? { wakeEnabled: response.result.wakeRegistered } : {}),
          ...(response.result.wakeNote !== undefined ? { wakeNote: response.result.wakeNote } : {}),
        }),
      );
      setTimelineWarning(response.result.timelineWarning);
      setTitle("");
      setDescription("");
      setAcceptanceCriteria("");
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

          <Pressable
            accessibilityRole="checkbox"
            accessibilityLabel="创建后立即启动流程"
            accessibilityState={{ checked: autoStart }}
            onPress={() => setAutoStart((value) => !value)}
            style={styles.checkboxRow}
          >
            <View style={[styles.checkbox, autoStart ? styles.checkboxOn : null]}>
              {autoStart ? <Text style={styles.checkboxMark}>✓</Text> : null}
            </View>
            <Text style={styles.chipText}>创建后立即启动流程</Text>
          </Pressable>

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
          {!wakeEligible ? (
            <Text style={styles.hint}>当前无可用的游离交互式对话（或为流程阶段会话），不会注册自动唤醒。</Text>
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
