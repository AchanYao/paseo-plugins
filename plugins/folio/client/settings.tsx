import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text } from "react-native";
import { folioSettings, type SaveFolioSettings } from "../shared/contract.js";
import { SITE_TOKEN_CLEARED, nextSavedToken } from "../shared/site-change.js";
import { validateSettingsDraft } from "../shared/url.js";

function SettingsForm({
  values,
  revision,
  save,
  saveError,
  saving,
  theme,
}: {
  values: { url: string; healthUrl: string; token: string; enableAgentTools: boolean };
  revision: string;
  save: SaveFolioSettings;
  saveError: string | null;
  saving: boolean;
  theme: PluginSurfaceProps["theme"];
}) {
  const [draft, setDraft] = useState(values);
  const [tokenEpoch, setTokenEpoch] = useState(0);
  const [typedToken, setTypedToken] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [localError, setLocalError] = useState("");

  const submit = async () => {
    setNotice("");
    setLocalError("");
    const parsed = validateSettingsDraft({ url: draft.url, healthUrl: draft.healthUrl, token: typedToken ?? "" });
    if (!parsed.ok) {
      setLocalError(parsed.message);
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
      {
        url: parsed.url,
        healthUrl: parsed.healthUrl,
        token: decision.token,
        enableAgentTools: draft.enableAgentTools,
      },
      revision,
    );
    if (!saved) return;
    setTypedToken(null);
    setNotice(decision.cleared ? SITE_TOKEN_CLEARED : "已保存。插件不会启动或停止 Folio，也不会把令牌写进日志。");
  };

  const clearToken = () => {
    setTypedToken("");
    setTokenEpoch((epoch) => epoch + 1);
  };

  return (
    <>
      <SettingsSection
        title="Folio"
        info="只保存站点地址、可选的健康检查地址和可选的访问令牌。令牌是 Folio admin 权限。Paseo 0.19.1 没有只写密钥存储，连上这个守护进程的客户端可以经设置读回。插件不启停 Folio，也不读数据目录或口令文件。"
      >
        <SettingsCard>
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
            hint="默认开启。普通交互式对话可查询 Folio 项目并创建任务；Folio 流程阶段 Agent 和后台 Agent 永远不会获得这些工具。保存后对新建或重开的对话生效。"
            value={draft.enableAgentTools}
            onValueChange={(enableAgentTools: boolean) => setDraft((current) => ({ ...current, enableAgentTools }))}
            disabled={saving}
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
        <Text style={{ color: notice === SITE_TOKEN_CLEARED ? theme.colors.statusWarning : theme.colors.statusSuccess, fontSize: 13 }}>{notice}</Text>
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
      values={{
        url: settings.values.url,
        healthUrl: settings.values.healthUrl,
        token: settings.values.token,
        enableAgentTools: settings.values.enableAgentTools,
      }}
      revision={settings.revision}
      save={settings.save}
      saveError={settings.saveError}
      saving={settings.saving}
      theme={theme}
    />
  );
}
