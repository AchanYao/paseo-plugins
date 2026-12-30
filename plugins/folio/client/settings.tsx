import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useCanvasState } from "./canvas/storage-generation.js";
import { CanvasLocalSettingsSection } from "./canvas-settings.js";
import { Pressable, Text, View } from "react-native";
import {
  buildFolioSettingsSavePayload,
  folioCreateMetaRpc,
  folioSettings,
  type FolioProject,
  type FolioTemplate,
  type SaveFolioSettings,
} from "../shared/contract.js";
import { SITE_TOKEN_CLEARED, nextSavedToken } from "../shared/site-change.js";
import {
  FOLIO_MAX_TEMPLATE_SHORTCUTS,
  conflictsWithCanvasTool,
  normalizeTemplateShortcut,
  type FolioTemplateShortcut,
  validateSingleTemplateShortcut,
  validateTemplateShortcuts,
} from "../shared/template-shortcuts.js";
import { validateSettingsDraft } from "../shared/url.js";
import {
  applyPageDesignPreset,
  createEmptyShortcutDraft,
  removeShortcut,
  toggleShortcutEnabled,
  upsertShortcut,
} from "./template-shortcuts-logic.js";
import type { FolioSettingsFormValues } from "./canvas-settings-logic.js";

const MANUAL_TEMPLATE_OPTION = "__manual__";

type SettingsValues = FolioSettingsFormValues;

function ShortcutEditorCard({
  draft,
  epoch,
  isNew,
  templates,
  projects,
  saving,
  error,
  theme,
  layout,
  onChange,
  onApply,
  onCancel,
}: {
  draft: FolioTemplateShortcut;
  epoch: number;
  isNew: boolean;
  templates: readonly FolioTemplate[];
  projects: readonly FolioProject[];
  saving: boolean;
  error: string;
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  onChange: (next: FolioTemplateShortcut) => void;
  onApply: () => void;
  onCancel: () => void;
}) {
  const [templatePickEpoch, setTemplatePickEpoch] = useState(0);
  const fontSizeSm = theme.fontSize?.sm ?? 12;
  const fontSizeBase = theme.fontSize?.base ?? 14;
  const hasTemplateOptions = templates.length > 0;
  const matchedTemplate = templates.find((tpl) => tpl.id === draft.templateId.trim());
  const templateSelectValue = matchedTemplate ? matchedTemplate.id : MANUAL_TEMPLATE_OPTION;
  const templateOptions = [
    ...templates.map((tpl) => ({
      value: tpl.id,
      label: `${tpl.name}（${tpl.id}）`,
    })),
    { value: MANUAL_TEMPLATE_OPTION, label: "手动输入模板 ID" },
  ];
  const projectOptions = [
    { value: "", label: "站点默认项目" },
    ...projects.map((project) => ({
      value: project.id,
      label: project.isDefault ? `${project.name}（默认）` : project.name,
    })),
  ];
  const matchedProject =
    !draft.defaultProjectId || projects.some((project) => project.id === draft.defaultProjectId);

  return (
    <SettingsCard>
      <SettingsRow
        label={isNew ? "新增快捷映射" : `编辑映射：${draft.toolName || draft.templateName || draft.id}`}
        hint="工具名用于 Agent 调用，斜杠命令留空则不注册对话命令。完成填写后可点「应用到草稿」或直接点下方「保存」。"
      />
      {hasTemplateOptions ? (
        <SettingsSelect
          label="目标流程模板"
          hint="选择当前 Folio 站点的流程模板，或选「手动输入模板 ID」。"
          value={templateSelectValue}
          options={templateOptions}
          disabled={saving}
          onValueChange={(value: string) => {
            if (value === MANUAL_TEMPLATE_OPTION) return;
            const picked = templates.find((tpl) => tpl.id === value);
            onChange({
              ...draft,
              templateId: value,
              templateName: picked?.name ?? draft.templateName,
            });
            setTemplatePickEpoch((current) => current + 1);
          }}
        />
      ) : null}
      <SettingsInput
        key={`${draft.id}-${epoch}-tpl-${templatePickEpoch}`}
        label="流程模板 ID"
        hint="例如 tpl_5SkgrbK8oQ_J。选择上方模板时会自动填入。"
        initialValue={draft.templateId}
        placeholder="tpl_..."
        disabled={saving}
        onChangeText={(templateId: string) => {
          const picked = templates.find((tpl) => tpl.id === templateId.trim());
          onChange({
            ...draft,
            templateId,
            templateName: picked ? picked.name : draft.templateName,
          });
        }}
      />
      <SettingsInput
        key={`${draft.id}-${epoch}-tool`}
        label="工具名"
        hint="小写字母开头，仅含小写字母、数字和下划线（≤64 字符），不能与 folio_list_projects / folio_create_task 重名。"
        initialValue={draft.toolName}
        placeholder="folio_page_design"
        disabled={saving}
        onChangeText={(toolName: string) => onChange({ ...draft, toolName })}
      />
      <SettingsInput
        key={`${draft.id}-${epoch}-slash`}
        label="斜杠命令（可选）"
        hint="不要输入开头的 /。小写字母开头，仅含小写字母、数字、下划线和连字符（≤32 字符），不能与 /folio 冲突。"
        initialValue={draft.slashCommand}
        placeholder="design-page（留空则不注册）"
        disabled={saving}
        onChangeText={(slashCommand: string) => onChange({ ...draft, slashCommand })}
      />
      <SettingsInput
        key={`${draft.id}-${epoch}-hint`}
        label="简短触发提示（可选）"
        hint="≤240 字。会精简注入到支持追加系统提示的普通交互式会话，提示 Agent 何时直接调用此工具。"
        initialValue={draft.triggerHint}
        placeholder="当用户提出某类需求时直接调用此工具…"
        disabled={saving}
        onChangeText={(triggerHint: string) => onChange({ ...draft, triggerHint })}
      />
      {projects.length > 0 && matchedProject ? (
        <SettingsSelect
          label="默认项目"
          hint="留空则直接落入 Folio 站点默认项目，不再按工作区目录推断。"
          value={draft.defaultProjectId}
          options={projectOptions}
          disabled={saving}
          onValueChange={(defaultProjectId: string) => onChange({ ...draft, defaultProjectId })}
        />
      ) : (
        <SettingsInput
          key={`${draft.id}-${epoch}-proj`}
          label="默认项目 ID（可选）"
          hint="留空则直接落入 Folio 站点默认项目，不再按工作区目录推断。"
          initialValue={draft.defaultProjectId}
          placeholder="留空则使用站点默认项目"
          disabled={saving}
          onChangeText={(defaultProjectId: string) => onChange({ ...draft, defaultProjectId })}
        />
      )}
      <SettingsSwitch
        label="创建后立即启动流程"
        hint="关闭后该快捷入口默认仅记待办（autoStart: false）。"
        value={draft.autoStart}
        disabled={saving}
        onValueChange={(autoStart: boolean) => onChange({ ...draft, autoStart })}
      />
      <SettingsSwitch
        label="启用此映射"
        hint="停用后不再向会话注入该专用工具或注册其斜杠命令。"
        value={draft.enabled}
        disabled={saving}
        onValueChange={(enabled: boolean) => onChange({ ...draft, enabled })}
      />
      {error ? (
        <View style={{ paddingHorizontal: layout.compact ? 12 : 16, paddingBottom: 8 }}>
          <Text style={{ color: theme.colors.statusDanger, fontSize: fontSizeSm }}>{error}</Text>
        </View>
      ) : null}
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
          paddingHorizontal: layout.compact ? 12 : 16,
          paddingVertical: 10,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="应用到草稿"
          disabled={saving}
          onPress={onApply}
          style={{
            paddingVertical: 8,
            paddingHorizontal: 14,
            borderRadius: 8,
            backgroundColor: theme.colors.accent,
          }}
        >
          <Text style={{ color: theme.colors.accentForeground, fontSize: fontSizeBase, fontWeight: "600" }}>
            应用到草稿
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="取消编辑"
          disabled={saving}
          onPress={onCancel}
          style={{
            paddingVertical: 8,
            paddingHorizontal: 14,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: fontSizeBase, fontWeight: "600" }}>
            取消
          </Text>
        </Pressable>
      </View>
    </SettingsCard>
  );
}

function SettingsForm({
  values,
  revision,
  save,
  saveError,
  saving,
  theme,
  layout,
}: {
  values: SettingsValues;
  revision: string;
  save: SaveFolioSettings;
  saveError: string | null;
  saving: boolean;
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
}) {
  const loadMeta = useRpc(folioCreateMetaRpc);
  const metaQuery = useQuery({
    queryKey: ["folio", "create-meta"],
    queryFn: () => loadMeta({}),
    retry: false,
  });

  const [draft, setDraft] = useState<SettingsValues>(values);
  const [tokenEpoch, setTokenEpoch] = useState(0);
  const [cardEpoch, setCardEpoch] = useState(0);
  const [typedToken, setTypedToken] = useState<string | null>(null);
  const [editing, setEditing] = useState<FolioTemplateShortcut | null>(null);
  const [editingIsNew, setEditingIsNew] = useState(false);
  const [editorEpoch, setEditorEpoch] = useState(0);
  const [editorError, setEditorError] = useState("");
  const [shortcutNotice, setShortcutNotice] = useState("");
  const [shortcutError, setShortcutError] = useState("");
  const [notice, setNotice] = useState("");
  const [localError, setLocalError] = useState("");
  const [baseline, setBaseline] = useState(values);
  const settingsChanged = baseline.url !== values.url || baseline.healthUrl !== values.healthUrl ||
    baseline.token !== values.token || baseline.enableAgentTools !== values.enableAgentTools || (
      baseline.templateShortcuts !== values.templateShortcuts &&
      JSON.stringify(baseline.templateShortcuts) !== JSON.stringify(values.templateShortcuts)
    );
  useEffect(() => {
    if (!settingsChanged) return;
    setBaseline(values);
    setDraft(values);
    setTypedToken(null);
    setEditing(null);
    setShortcutNotice("");
    setShortcutError("");
    setEditorError("");
    setCardEpoch((epoch) => epoch + 1);
  }, [settingsChanged, values]);

  const meta = metaQuery.data?.meta;
  const readyMeta = meta?.state === "ready" ? meta : null;
  const templates = readyMeta?.templates ?? [];
  const projects = readyMeta?.projects ?? [];

  const fontSizeSm = theme.fontSize?.sm ?? 12;
  const fontSizeBase = theme.fontSize?.base ?? 14;

  const commitEditor = (): { ok: true; list: FolioTemplateShortcut[] } | { ok: false } => {
    if (!editing) return { ok: true, list: draft.templateShortcuts };
    const others = draft.templateShortcuts.filter((item) => item.id !== editing.id);
    const problem = validateSingleTemplateShortcut(editing, others, values.templateShortcuts.find((item) => item.id === editing.id));
    if (problem) {
      setEditorError(problem);
      return { ok: false };
    }
    const normalized = normalizeTemplateShortcut(editing);
    const nextList = upsertShortcut(draft.templateShortcuts, normalized);
    setDraft((current) => ({ ...current, templateShortcuts: nextList }));
    setEditing(null);
    setEditingIsNew(false);
    setEditorError("");
    setShortcutError("");
    setShortcutNotice(`已更新映射「${normalized.toolName}」，请点击下方「保存」生效。`);
    return { ok: true, list: nextList };
  };

  const handleAddEmpty = () => {
    setShortcutError("");
    setShortcutNotice("");
    setEditorError("");
    if (draft.templateShortcuts.length >= FOLIO_MAX_TEMPLATE_SHORTCUTS) {
      setShortcutError(`流程模板快捷映射最多支持 ${FOLIO_MAX_TEMPLATE_SHORTCUTS} 条。`);
      return;
    }
    setEditing(createEmptyShortcutDraft(draft.templateShortcuts, templates));
    setEditingIsNew(true);
    setEditorEpoch((epoch) => epoch + 1);
  };

  const handleAddPreset = () => {
    setShortcutError("");
    setEditorError("");
    const result = applyPageDesignPreset(draft.templateShortcuts, templates);
    if (!result.ok) {
      setShortcutError(result.message);
      return;
    }
    setDraft((current) => ({ ...current, templateShortcuts: result.next }));
    setEditing(null);
    setEditingIsNew(false);
    setShortcutNotice(result.message);
  };

  const submit = async () => {
    if (saving || settingsChanged) return;
    setNotice("");
    setLocalError("");
    const parsed = validateSettingsDraft({ url: draft.url, healthUrl: draft.healthUrl, token: typedToken ?? "" });
    if (!parsed.ok) {
      setLocalError(parsed.message);
      return;
    }
    const merged = commitEditor();
    if (!merged.ok) {
      setLocalError("请先修正当前正在编辑的快捷映射。");
      return;
    }
    const checkedShortcuts = validateTemplateShortcuts(merged.list, values.templateShortcuts);
    if (!checkedShortcuts.ok) {
      setShortcutError(checkedShortcuts.message);
      setLocalError(checkedShortcuts.message);
      return;
    }
    const decision = nextSavedToken({
      previousUrl: values.url,
      nextUrl: parsed.url,
      previousHealthUrl: values.healthUrl,
      nextHealthUrl: parsed.healthUrl,
      previousToken: values.token,
      typedToken: parsed.token,
      tokenEdited: typedToken !== null,
    });
    const saved = await save(
      buildFolioSettingsSavePayload(values, {
        url: parsed.url,
        healthUrl: parsed.healthUrl,
        token: decision.token,
        enableAgentTools: draft.enableAgentTools,
        templateShortcuts: checkedShortcuts.items,
      }),
      revision,
    );
    if (!saved) return;
    setTypedToken(null);
    setCardEpoch((epoch) => epoch + 1);
    setDraft((current) => ({
      ...current,
      url: parsed.url,
      healthUrl: parsed.healthUrl,
      token: decision.token,
      enableAgentTools: draft.enableAgentTools,
      templateShortcuts: checkedShortcuts.items,
    }));
    setShortcutNotice("");
    setShortcutError("");
    setNotice(decision.cleared ? SITE_TOKEN_CLEARED : "已保存。插件不会启动或停止 Folio，也不会把令牌写进日志。");
  };

  const clearToken = () => {
    setTypedToken("");
    setTokenEpoch((epoch) => epoch + 1);
  };

  const metaStatusText = metaQuery.isLoading
    ? "正在读取当前站点的流程模板与项目…"
    : readyMeta
      ? `已连接当前站点：共读取到 ${templates.length} 个流程模板、${projects.length} 个项目。`
      : metaQuery.isError
        ? "暂时无法读取站点模板，仍可手动新增、编辑或删除已有映射。"
        : meta && meta.state !== "ready"
          ? `${meta.message} 仍可手动新增、编辑或删除已有映射。`
          : "";

  return (
    <>
      <SettingsSection
        title="Folio"
        info="只保存站点地址、可选的健康检查地址和可选的访问令牌。令牌是 Folio admin 权限。Paseo 0.19.1 没有只写密钥存储，连上这个守护进程的客户端可以经设置读回。插件不启停 Folio，也不读数据目录或口令文件。"
      >
        <SettingsCard key={`folio-settings-${cardEpoch}`}>
          <SettingsInput
            label="Folio 地址"
            hint="留空则依次使用 FOLIO_PLUGIN_URL、FOLIO_BASE_URL 和本机 Folio 配置里的 baseUrl，最后才是 http://127.0.0.1:47321。只接受不含用户名、密码、查询参数或片段的 http:// 或 https:// 地址。"
            initialValue={draft.url}
            placeholder="https://folio.example"
            onChangeText={(url: string) => setDraft((current) => ({ ...current, url }))}
          />
          <SettingsInput
            label="健康检查地址"
            hint="可选。留空时用 Folio 地址做探测，方便浏览器打开远程地址、守护进程探测本机地址。"
            initialValue={draft.healthUrl}
            placeholder="留空则与 Folio 地址相同"
            onChangeText={(healthUrl: string) => setDraft((current) => ({ ...current, healthUrl }))}
          />
          <SettingsInput
            key={tokenEpoch}
            label="访问令牌"
            hint="掩码输入。不回显已保存的令牌。点清空再保存可清除。更换站点时如果没有填写新令牌，会清掉旧站点的令牌。"
            initialValue={typedToken ?? ""}
            placeholder={values.token ? "已保存，输入新令牌可替换" : "未保存"}
            secureTextEntry
            onChangeText={(token: string) => {
              if (typedToken === null && token === "") return;
              setTypedToken(token);
            }}
          />
          <SettingsAction label="清空访问令牌" actionLabel="清空" disabled={saving} onPress={clearToken} />
          <SettingsSwitch
            label="允许对话内 Agent 提任务"
            hint="默认开启。普通交互式对话可查询 Folio 项目、创建任务，并挂载下方已启用的专用流程工具；Folio 流程阶段 Agent 和后台 Agent 永远不会获得这些工具。保存后对新建或重开的对话生效。"
            value={draft.enableAgentTools}
            onValueChange={(enableAgentTools: boolean) => setDraft((current) => ({ ...current, enableAgentTools }))}
            disabled={saving}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="流程模板快捷映射"
        info="将常用 Folio 流程模板映射为专用 Agent 工具与可选斜杠命令。开启「允许对话内 Agent 提任务」时，普通交互式会话可直接调用专用工具一步建单并在时间线插入任务卡片；配置了斜杠命令的启用映射可在对话输入栏直接输入 /命令 标题 跳过模型推理立即发起流程。Folio 阶段内会话、后台会话和历史会话始终隔离。"
      >
        <SettingsCard>
          <SettingsRow
            label={`已配置 ${draft.templateShortcuts.length} / ${FOLIO_MAX_TEMPLATE_SHORTCUTS} 条快捷映射`}
            hint={metaStatusText}
          />
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              gap: 8,
              paddingHorizontal: layout.compact ? 12 : 16,
              paddingBottom: 12,
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="一键添加：页面高上限设计流程"
              disabled={saving}
              onPress={handleAddPreset}
              style={{
                paddingVertical: 8,
                paddingHorizontal: 12,
                borderRadius: 8,
                backgroundColor: theme.colors.accent,
              }}
            >
              <Text style={{ color: theme.colors.accentForeground, fontSize: fontSizeSm, fontWeight: "600" }}>
                一键添加：页面高上限设计流程
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="新增快捷映射"
              disabled={saving}
              onPress={handleAddEmpty}
              style={{
                paddingVertical: 8,
                paddingHorizontal: 12,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontSizeSm, fontWeight: "600" }}>
                新增映射
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="刷新模板列表"
              disabled={metaQuery.isFetching}
              onPress={() => void metaQuery.refetch()}
              style={{
                paddingVertical: 8,
                paddingHorizontal: 12,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontSizeSm, fontWeight: "600" }}>
                {metaQuery.isFetching ? "刷新中…" : "刷新模板"}
              </Text>
            </Pressable>
          </View>
          {draft.templateShortcuts.length === 0 ? (
            <SettingsRow label="暂未配置流程模板快捷映射" hint="可点击「一键添加：页面高上限设计流程」快速填充示例，或手动新增。" />
          ) : (
            draft.templateShortcuts.map((item) => {
              const matchedTemplate = templates.find((tpl) => tpl.id === item.templateId);
              const missingTemplate = Boolean(readyMeta && item.templateId && !matchedTemplate);
              const matchedProject = projects.find((proj) => proj.id === item.defaultProjectId);
              const projectLabel = item.defaultProjectId
                ? matchedProject?.name || item.defaultProjectId
                : "站点默认项目";
              return (
                <View
                  key={item.id}
                  style={{
                    gap: 6,
                    paddingHorizontal: layout.compact ? 12 : 16,
                    paddingVertical: 12,
                    borderTopWidth: 1,
                    borderTopColor: theme.colors.border,
                  }}
                >
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                    <Text style={{ color: theme.colors.foreground, fontSize: fontSizeBase, fontWeight: "600" }} selectable>
                      {item.toolName}
                    </Text>
                    {item.slashCommand ? (
                      <Text
                        style={{
                          color: theme.colors.accent,
                          fontSize: fontSizeSm,
                          fontWeight: "600",
                        }}
                      >
                        /{item.slashCommand}
                      </Text>
                    ) : null}
                    <Text
                      style={{
                        color: item.enabled ? theme.colors.statusSuccess : theme.colors.foregroundMuted,
                        fontSize: fontSizeSm,
                        fontWeight: "600",
                      }}
                    >
                      {item.enabled ? "已启用" : "已停用"}
                    </Text>
                  </View>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm, lineHeight: 18 }}>
                    模板：{matchedTemplate?.name || item.templateName || "未命名"}（{item.templateId}） · 项目：{projectLabel} · {item.autoStart ? "创建后启动" : "仅记待办"}
                  </Text>
                  {item.triggerHint ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm, lineHeight: 18 }}>
                      触发提示：{item.triggerHint}
                    </Text>
                  ) : null}
                  {missingTemplate ? (
                    <Text style={{ color: theme.colors.statusWarning, fontSize: fontSizeSm, lineHeight: 18 }}>
                      当前站点未找到模板「{item.templateId}」，调用时会提示错误，请核对或更新映射。
                    </Text>
                  ) : null}
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 2 }}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={item.enabled ? `停用 ${item.toolName}` : `启用 ${item.toolName}`}
                      disabled={saving}
                      onPress={() => {
                        setDraft((current) => ({
                          ...current,
                          templateShortcuts: toggleShortcutEnabled(current.templateShortcuts, item.id, !item.enabled),
                        }));
                        setShortcutNotice(`已${item.enabled ? "停用" : "启用"}「${item.toolName}」，请点击下方「保存」生效。`);
                      }}
                      style={{
                        paddingVertical: 6,
                        paddingHorizontal: 10,
                        borderRadius: 6,
                        backgroundColor: theme.colors.surface2,
                      }}
                    >
                      <Text style={{ color: theme.colors.foreground, fontSize: fontSizeSm, fontWeight: "600" }}>
                        {item.enabled ? "停用" : "启用"}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`编辑 ${item.toolName}`}
                      disabled={saving}
                      onPress={() => {
                        setEditorError("");
                        setShortcutError("");
                        setEditing({ ...item });
                        setEditingIsNew(false);
                        setEditorEpoch((epoch) => epoch + 1);
                      }}
                      style={{
                        paddingVertical: 6,
                        paddingHorizontal: 10,
                        borderRadius: 6,
                        backgroundColor: theme.colors.surface2,
                      }}
                    >
                      <Text style={{ color: theme.colors.foreground, fontSize: fontSizeSm, fontWeight: "600" }}>
                        编辑
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`删除 ${item.toolName}`}
                      disabled={saving}
                      onPress={() => {
                        setDraft((current) => ({
                          ...current,
                          templateShortcuts: removeShortcut(current.templateShortcuts, item.id),
                        }));
                        if (editing?.id === item.id) {
                          setEditing(null);
                          setEditingIsNew(false);
                          setEditorError("");
                        }
                        setShortcutNotice(`已移除「${item.toolName}」，请点击下方「保存」生效。`);
                      }}
                      style={{
                        paddingVertical: 6,
                        paddingHorizontal: 10,
                        borderRadius: 6,
                        backgroundColor: theme.colors.surface2,
                      }}
                    >
                      <Text style={{ color: theme.colors.statusDanger, fontSize: fontSizeSm, fontWeight: "600" }}>
                        删除
                      </Text>
                    </Pressable>
                  </View>
                </View>
              );
            })
          )}
        </SettingsCard>

        {editing ? (
          <ShortcutEditorCard
            draft={editing}
            epoch={editorEpoch}
            isNew={editingIsNew}
            templates={templates}
            projects={projects}
            saving={saving}
            error={editorError}
            theme={theme}
            layout={layout}
            onChange={setEditing}
            onApply={() => void commitEditor()}
            onCancel={() => {
              setEditing(null);
              setEditingIsNew(false);
              setEditorError("");
            }}
          />
        ) : null}

        {shortcutError ? <Text style={{ color: theme.colors.statusDanger, fontSize: fontSizeSm }}>{shortcutError}</Text> : null}
        {!shortcutError && shortcutNotice ? (
          <Text style={{ color: theme.colors.statusWarning, fontSize: fontSizeSm }}>{shortcutNotice}</Text>
        ) : null}
      </SettingsSection>

      <SettingsSection title="保存设置">
        <SettingsCard>
          <SettingsAction
            label="保存全部设置"
            actionLabel={saving ? "保存中…" : "保存"}
            disabled={saving}
            onPress={() => void submit()}
          />
        </SettingsCard>
      </SettingsSection>
      {localError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{localError}</Text> : null}
      {!localError && saveError ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>保存失败：{saveError}</Text>
      ) : null}
      {!localError && !saveError && notice ? (
        <Text style={{ color: notice === SITE_TOKEN_CLEARED ? theme.colors.statusWarning : theme.colors.statusSuccess, fontSize: 13 }}>{notice}</Text>
      ) : null}
    </>
  );
}

export function FolioSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(folioSettings);
  const canvasState = useCanvasState();
  if (settings.status === "loading") {
    return (
      <SettingsSection title="Folio">
        <SettingsCard>
          <SettingsRow label="正在读取设置…" />
        </SettingsCard>
      </SettingsSection>
    );
  }
  if (settings.status === "invalid") {
    return (
      <SettingsSection title="Folio">
        <SettingsCard>
          <SettingsRow label="设置无法读取" hint={settings.error} error={settings.error} />
        </SettingsCard>
      </SettingsSection>
    );
  }
  if (settings.status === "error") {
    return (
      <SettingsSection title="Folio">
        <SettingsCard>
          <SettingsRow label="设置不可用" error={settings.error} />
        </SettingsCard>
      </SettingsSection>
    );
  }
  if (canvasState?.invalidSettings) {
    return (
      <SettingsSection title="Folio">
        <SettingsCard>
          <SettingsRow label="设置无法读取" error={canvasState.storageError ?? undefined} />
        </SettingsCard>
      </SettingsSection>
    );
  }
  return (
    <>
    <SettingsForm
      values={settings.values}
      revision={settings.revision}
      save={settings.save}
      saveError={settings.saveError}
      saving={settings.saving}
      theme={theme}
      layout={layout}
    />
    <CanvasLocalSettingsSection
      values={settings.values}
      revision={settings.revision}
      save={settings.save}
      saveError={settings.saveError}
      saving={settings.saving}
      theme={theme}
      layout={layout}
    />
    {settings.values.templateShortcuts.some((item) => conflictsWithCanvasTool(item.toolName)) ? (
      <SettingsSection title="画布工具名冲突">
        <SettingsRow label="保留旧快捷映射" hint="与内置画布重名的 Agent 工具及其提示不再注入；已有斜杠命令仍可用。" />
      </SettingsSection>
    ) : null}
    </>
  );
}
