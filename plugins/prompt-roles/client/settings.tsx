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
  promptRolesResetDefaultsRpc,
  promptRolesSettings,
  promptRolesStorageInfoRpc,
  type PromptRolesSettingsValues,
  type SavePromptRolesSettings,
} from "../shared/contract.js";
import { validateStorageDir } from "../shared/template.js";
import { PROMPT_ROLES_QUERY_KEY } from "./use-store.js";

function PromptRolesSettingsForm({
  values,
  revision,
  save,
  saveError,
  saving,
  theme,
  notice,
  onNotice,
}: {
  values: PromptRolesSettingsValues;
  revision: string;
  save: SavePromptRolesSettings;
  saveError: string | null;
  saving: boolean;
  theme: PluginSurfaceProps["theme"];
  notice: string;
  onNotice: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const fetchStorageInfo = useRpc(promptRolesStorageInfoRpc);
  const runResetDefaults = useRpc(promptRolesResetDefaultsRpc);

  const storageInfo = useQuery({
    queryKey: ["prompt-roles", "storage-info", revision, values.storageDir] as const,
    queryFn: () => fetchStorageInfo({}),
  });

  const [draft, setDraft] = useState<PromptRolesSettingsValues>(values);
  const [localError, setLocalError] = useState("");
  const [confirmResetAll, setConfirmResetAll] = useState(false);
  const [resetting, setResetting] = useState(false);

  useEffect(() => {
    setDraft(values);
  }, [revision, values.enableSystemPromptInjection, values.storageDir]);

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
        enableSystemPromptInjection: draft.enableSystemPromptInjection,
        storageDir: check.normalized,
      },
      revision,
    );
    if (!ok) return;
    await queryClient.invalidateQueries({ queryKey: ["prompt-roles"] });
    const latest = await fetchStorageInfo({}).catch(() => null);
    if (latest?.error) {
      setLocalError(latest.error);
      return;
    }
    const effectivePath = latest?.storeFile ?? (check.normalized || "守护进程默认私有目录");
    onNotice(`已保存设置。当前数据文件：${effectivePath}`);
  };

  const handleReset = async (scope: "builtins" | "all") => {
    if (scope === "all" && !confirmResetAll) {
      setConfirmResetAll(true);
      onNotice("再次点击「确认完全重置」将清空所有自定义模板、自定义角色与会话绑定。");
      return;
    }
    setLocalError("");
    setResetting(true);
    try {
      const res = await runResetDefaults({ scope });
      setConfirmResetAll(false);
      await queryClient.invalidateQueries({ queryKey: PROMPT_ROLES_QUERY_KEY });
      onNotice(
        scope === "all"
          ? `已完成完全重置（保留 ${res.promptCount} 个内置模板与 ${res.roleCount} 个内置角色）。`
          : `已恢复内置模板与角色默认内容（当前共 ${res.promptCount} 个模板、${res.roleCount} 个角色）。`,
      );
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "重置失败");
    } finally {
      setResetting(false);
    }
  };

  return (
    <>
      <SettingsSection
        title="提示词与协作角色（Prompt & Roles）"
        info="控制会话级 <active-role> 系统提示词自动注入、数据持久化目录以及默认库恢复。数据仅保存在宿主机私有 JSON 文件中，绝不写入项目 Git 工作区。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="允许自动注入会话协作角色（<active-role>）"
            hint="默认开启。普通交互式会话打开或重开时，将当前会话绑定的角色以安全边界封装的 <active-role> 块附加到系统提示词；后台会话、历史会话与 Folio 流程会话永远不会注入。"
            value={draft.enableSystemPromptInjection}
            onValueChange={(enableSystemPromptInjection: boolean) =>
              setDraft((current) => ({ ...current, enableSystemPromptInjection }))
            }
            disabled={saving}
          />
          <SettingsInput
            key={revision}
            label="自定义数据存储目录"
            hint="可选。留空默认保存在 PASEO_HOME/prompt-roles-data/store.json；自定义须为宿主机专用绝对路径，禁止根目录与目录穿越。"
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
            hint="校验路径合法性并持久化至守护进程插件配置"
            actionLabel={saving ? "保存中…" : "保存"}
            disabled={saving}
            onPress={() => void submit()}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="数据维护">
        <SettingsCard>
          <SettingsAction
            label="恢复内置模板与角色默认内容"
            hint="仅还原对内置项的修改与默认置顶状态，保留你创建的自定义模板、角色与会话绑定。"
            actionLabel={resetting ? "处理中…" : "恢复内置"}
            disabled={resetting}
            onPress={() => void handleReset("builtins")}
          />
          <SettingsAction
            label="完全重置为初始状态"
            hint="清空全部自定义模板、自定义角色、置顶偏好与会话角色绑定。"
            actionLabel={confirmResetAll ? "确认完全重置" : "完全重置"}
            disabled={resetting}
            onPress={() => void handleReset("all")}
          />
        </SettingsCard>
      </SettingsSection>

      <View style={{ paddingHorizontal: 4, paddingTop: 6, gap: 4 }}>
        {storageInfo.data?.error ? (
          <Text style={{ color: theme.colors.statusWarning, fontSize: theme.fontSize?.sm ?? 12 }}>
            已保存目录无效（{storageInfo.data.error}），当前默认目录：{storageInfo.data.baseDir}
          </Text>
        ) : storageInfo.data && !notice ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
            当前存储文件：{storageInfo.data.storeFile}
            {storageInfo.data.isCustom ? "（自定义目录）" : "（默认私有目录）"}
          </Text>
        ) : null}

        {!localError && saveError ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.sm ?? 12 }}>
            保存失败：{saveError}
          </Text>
        ) : null}

        {!localError && !saveError && notice ? (
          <Text style={{ color: theme.colors.statusSuccess, fontSize: theme.fontSize?.sm ?? 12 }}>
            ✓ {notice}
          </Text>
        ) : null}
      </View>
    </>
  );
}

export function PromptRolesSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(promptRolesSettings);
  const [savedNotice, setSavedNotice] = useState("");

  if (settings.status === "loading") {
    return (
      <SettingsSection title="提示词与协作角色（Prompt & Roles）">
        <SettingsCard>
          <SettingsRow label="正在读取设置…" />
        </SettingsCard>
      </SettingsSection>
    );
  }
  if (settings.status === "invalid") {
    const canReset = "reset" in settings && typeof settings.reset === "function";
    return (
      <SettingsSection title="提示词与协作角色（Prompt & Roles）">
        <SettingsCard>
          <SettingsRow
            label="设置无法读取（已暂停自动角色注入）"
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
      <SettingsSection title="提示词与协作角色（Prompt & Roles）">
        <SettingsCard>
          <SettingsRow label="设置不可用" error={settings.error} />
        </SettingsCard>
      </SettingsSection>
    );
  }

  return (
    <PromptRolesSettingsForm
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
