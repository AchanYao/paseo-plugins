import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import {
  canvasSettings,
  canvasStorageInfoRpc,
  type CanvasSettingsValues,
  type SaveCanvasSettings,
} from "../shared/contract.js";
import { validateStorageDir } from "../shared/format.js";

function CanvasSettingsForm({
  values,
  revision,
  save,
  saveError,
  saving,
  theme,
  notice,
  onNotice,
}: {
  values: CanvasSettingsValues;
  revision: string;
  save: SaveCanvasSettings;
  saveError: string | null;
  saving: boolean;
  theme: PluginSurfaceProps["theme"];
  notice: string;
  onNotice: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const fetchStorageInfo = useRpc(canvasStorageInfoRpc);
  const storageInfo = useQuery({
    queryKey: ["canvas", "storage-info", revision, values.storageDir] as const,
    queryFn: () => fetchStorageInfo({}),
  });

  const [draft, setDraft] = useState<CanvasSettingsValues>(values);
  const [localError, setLocalError] = useState("");

  useEffect(() => {
    setDraft(values);
  }, [revision, values.enableAgentTools, values.allowFolioStageAgents, values.storageDir]);

  const submit = async () => {
    setLocalError("");
    onNotice("");
    const check = validateStorageDir(draft.storageDir, "any");
    if (!check.ok) {
      setLocalError(check.message);
      return;
    }
    const ok = await save(
      {
        enableAgentTools: draft.enableAgentTools,
        allowFolioStageAgents: draft.allowFolioStageAgents,
        storageDir: check.normalized,
      },
      revision,
    );
    if (!ok) return;
    await queryClient.invalidateQueries({ queryKey: ["canvas", "storage-info"] });
    const latest = await fetchStorageInfo({}).catch(() => null);
    if (latest?.error) {
      setLocalError(latest.error);
      return;
    }
    const effectivePath = latest?.baseDir ?? (check.normalized || "守护进程默认私有目录");
    onNotice(`已保存。当前有效存储路径：${effectivePath}（项目 Git 工作区零写入）`);
  };

  return (
    <>
      <SettingsSection
        title="画布与标注（Canvas）"
        info="控制交互式对话中的 Agent 画布工具注入与宿主机存储目录。画布与批注按工作区隔离保存在宿主机私有目录，绝不写入项目 Git 仓库。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="启用对话内 Agent 画布工具"
            hint="默认开启。普通交互式对话获得完整 5 工具（canvas_create / create_review / read / patch / get_annotations）；Folio 阶段会话按下方开关获得精修与导出子集。关闭后两类会话均不再注入。后台代理、非交互与历史会话始终屏蔽。保存后对新开或重开的会话生效。"
            value={draft.enableAgentTools}
            onValueChange={(enableAgentTools: boolean) =>
              setDraft((current) => ({ ...current, enableAgentTools }))
            }
            disabled={saving}
          />
          <SettingsSwitch
            label="允许 Folio 阶段 Agent 使用画布工具"
            hint="默认开启（受总开关约束）。仅用于 Folio 阶段内的交互草稿精修（点选/框选高频修改并单向入库为 Folio 附件）；正式看图、审阅与拍板由 Folio 承接，不注入决策审阅工具（canvas_create_review）。后台代理、非交互与历史会话始终屏蔽。保存后对新开或重开的会话生效。"
            value={draft.allowFolioStageAgents}
            onValueChange={(allowFolioStageAgents: boolean) =>
              setDraft((current) => ({ ...current, allowFolioStageAgents }))
            }
            disabled={saving || !draft.enableAgentTools}
          />
          <SettingsInput
            key={revision}
            label="画布数据存储目录"
            hint="可选。留空则默认存入守护进程私有目录（PASEO_HOME/canvas-data/<workspaceKey>/）；自定义须为宿主机专用绝对路径，禁止根目录与目录穿越。"
            initialValue={draft.storageDir}
            placeholder="留空使用守护进程默认私有目录"
            error={localError || null}
            disabled={saving}
            onChangeText={(storageDir: string) =>
              setDraft((current) => ({ ...current, storageDir }))
            }
          />
          <SettingsAction
            label="保存设置"
            hint="校验目录合法性并持久化至守护进程插件配置"
            actionLabel={saving ? "保存中…" : "保存"}
            disabled={saving}
            onPress={() => void submit()}
          />
        </SettingsCard>
      </SettingsSection>

      <View style={{ paddingHorizontal: 4, paddingTop: 6, gap: 4 }}>
        {storageInfo.data?.error ? (
          <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
            已保存目录无效（{storageInfo.data.error}），当前默认根目录：{storageInfo.data.baseDir}
          </Text>
        ) : storageInfo.data && !notice ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            当前有效存储根目录：{storageInfo.data.baseDir}
            {storageInfo.data.isCustom ? "（自定义目录）" : "（默认私有目录）"}
          </Text>
        ) : null}

        {!localError && saveError ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>
            保存失败：{saveError}
          </Text>
        ) : null}

        {!localError && !saveError && notice ? (
          <Text style={{ color: theme.colors.statusSuccess, fontSize: 13 }}>✓ {notice}</Text>
        ) : null}
      </View>
    </>
  );
}

export function CanvasSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(canvasSettings);
  const [savedNotice, setSavedNotice] = useState("");

  if (settings.status === "loading") {
    return (
      <SettingsSection title="画布与标注（Canvas）">
        <SettingsCard>
          <SettingsRow label="正在读取设置…" />
        </SettingsCard>
      </SettingsSection>
    );
  }
  if (settings.status === "invalid") {
    const canReset = "reset" in settings && typeof settings.reset === "function";
    return (
      <SettingsSection title="画布与标注（Canvas）">
        <SettingsCard>
          <SettingsRow
            label="设置无法读取（已暂停自动注入画布工具）"
            hint={settings.error}
            error={settings.error}
          />
          {canReset ? (
            <SettingsAction
              label="恢复默认设置"
              actionLabel="重置"
              onPress={() => {
                setSavedNotice("");
                void (settings as { reset: () => Promise<unknown> }).reset();
              }}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    );
  }
  if (settings.status === "error") {
    return (
      <SettingsSection title="画布与标注（Canvas）">
        <SettingsCard>
          <SettingsRow label="设置不可用" error={settings.error} />
        </SettingsCard>
      </SettingsSection>
    );
  }
  return (
    <CanvasSettingsForm
      values={settings.values}
      revision={settings.revision}
      save={settings.save}
      saveError={settings.saveError}
      saving={settings.saving}
      theme={theme}
      notice={savedNotice}
      onNotice={setSavedNotice}
    />
  );
}
