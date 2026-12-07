import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text } from "react-native";
import { folioSettings, type SaveFolioSettings } from "../shared/contract.js";
import { validateSettingsDraft } from "../shared/url.js";

function SettingsForm({
  values,
  revision,
  save,
  saveError,
  saving,
  theme,
}: {
  values: { url: string; healthUrl: string };
  revision: string;
  save: SaveFolioSettings;
  saveError: string | null;
  saving: boolean;
  theme: PluginSurfaceProps["theme"];
}) {
  const [draft, setDraft] = useState(values);
  const [notice, setNotice] = useState("");
  const [localError, setLocalError] = useState("");

  const submit = async () => {
    setNotice("");
    setLocalError("");
    const parsed = validateSettingsDraft(draft);
    if (!parsed.ok) {
      setLocalError(parsed.message);
      return;
    }
    const saved = await save({ url: parsed.url, healthUrl: parsed.healthUrl }, revision);
    if (saved) setNotice("已保存。插件不会启动或停止 Folio。");
  };

  return (
    <>
      <SettingsSection title="Folio" info="只保存打开地址和可选的健康检查地址。插件不启停 Folio。">
        <SettingsCard>
          <SettingsInput
            label="Folio 地址"
            hint="留空使用 http://127.0.0.1:47321。只接受不含用户名、密码、查询参数或片段的 http:// 或 https:// 地址。"
            initialValue={draft.url}
            placeholder="http://127.0.0.1:47321"
            onChangeText={(url: string) => setDraft((current) => ({ ...current, url }))}
          />
          <SettingsInput
            label="健康检查地址"
            hint="可选。留空时用 Folio 地址做探测，方便浏览器打开远程地址、守护进程探测本机地址。"
            initialValue={draft.healthUrl}
            placeholder="留空则与 Folio 地址相同"
            onChangeText={(healthUrl: string) => setDraft((current) => ({ ...current, healthUrl }))}
          />
          <SettingsAction
            label="保存"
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
        <Text style={{ color: theme.colors.statusSuccess, fontSize: 13 }}>{notice}</Text>
      ) : null}
    </>
  );
}

export function FolioSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(folioSettings);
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
  return (
    <SettingsForm
      key={settings.revision}
      values={{ url: settings.values.url, healthUrl: settings.values.healthUrl }}
      revision={settings.revision}
      save={settings.save}
      saveError={settings.saveError}
      saving={settings.saving}
      theme={theme}
    />
  );
}
