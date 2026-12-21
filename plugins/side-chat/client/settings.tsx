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
import { Pressable, Text, View } from "react-native";
import {
  sideChatSettings,
  sideChatStorageInfoRpc,
  type SaveSideChatSettings,
  type SideAskMode,
  type SideChatSettingsValues,
} from "../shared/contract.js";
import {
  resolveNextSavedEndpointApiKey,
  sideAskModeLabel,
  validateEndpointUrl,
  validateStorageDir,
} from "../shared/format.js";

const SIDE_ASK_MODES: readonly SideAskMode[] = ["scratchpad", "endpoint", "command"];
const ENDPOINT_KEY_CLEARED_PREFIX = "已保存。由于副聊接口站点发生变更或清空，旧站点的已存 API Key 已自动清除。";

function SideChatSettingsForm({
  values,
  revision,
  save,
  saveError,
  saving,
  theme,
  notice,
  onNotice,
}: {
  values: SideChatSettingsValues;
  revision: string;
  save: SaveSideChatSettings;
  saveError: string | null;
  saving: boolean;
  theme: PluginSurfaceProps["theme"];
  notice: string;
  onNotice: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const fetchStorageInfo = useRpc(sideChatStorageInfoRpc);
  const storageInfo = useQuery({
    queryKey: ["side-chat", "storage-info", revision, values.storageDir, values.sideAskMode] as const,
    queryFn: () => fetchStorageInfo({}),
  });

  const [draft, setDraft] = useState<SideChatSettingsValues>(values);
  const [typedApiKey, setTypedApiKey] = useState<string | null>(null);
  const [apiKeyEpoch, setApiKeyEpoch] = useState(0);
  const [storageError, setStorageError] = useState("");
  const [endpointError, setEndpointError] = useState("");

  useEffect(() => {
    setDraft(values);
    setTypedApiKey(null);
  }, [
    revision,
    values.sideAskMode,
    values.endpointUrl,
    values.endpointModel,
    values.endpointApiKey,
    values.localCommand,
    values.fallbackToScratchpad,
    values.sideAskTimeoutMs,
    values.storageDir,
  ]);

  const clearApiKey = () => {
    setTypedApiKey("");
    setApiKeyEpoch((epoch) => epoch + 1);
  };

  const submit = async () => {
    setStorageError("");
    setEndpointError("");
    onNotice("");

    const dirCheck = validateStorageDir(draft.storageDir, "any");
    if (!dirCheck.ok) {
      setStorageError(dirCheck.message);
      return;
    }

    let normalizedEndpointUrl = "";
    if (draft.sideAskMode === "endpoint") {
      const urlCheck = validateEndpointUrl(draft.endpointUrl);
      if (!urlCheck.ok) {
        setEndpointError(urlCheck.message);
        return;
      }
      normalizedEndpointUrl = urlCheck.normalized;
    } else {
      const urlCheck = validateEndpointUrl(draft.endpointUrl);
      if (urlCheck.ok) {
        normalizedEndpointUrl = urlCheck.normalized;
      } else {
        const prevCheck = validateEndpointUrl(values.endpointUrl);
        normalizedEndpointUrl = prevCheck.ok ? prevCheck.normalized : "";
      }
    }

    const keyDecision = resolveNextSavedEndpointApiKey({
      previousEndpointUrl: values.endpointUrl,
      nextEndpointUrl: normalizedEndpointUrl,
      previousApiKey: values.endpointApiKey,
      typedApiKey,
    });

    const ok = await save(
      {
        ...draft,
        endpointUrl: normalizedEndpointUrl,
        endpointModel: draft.endpointModel.trim() || "gpt-4o-mini",
        endpointApiKey: keyDecision.apiKey,
        localCommand: draft.localCommand.trim(),
        storageDir: dirCheck.normalized,
      },
      revision,
    );
    if (!ok) return;

    setTypedApiKey(null);
    await queryClient.invalidateQueries({ queryKey: ["side-chat", "storage-info"] });
    const latest = await fetchStorageInfo({}).catch(() => null);
    if (latest?.error) {
      setStorageError(latest.error);
      return;
    }
    const effectivePath = latest?.baseDir ?? (dirCheck.normalized || "守护进程默认私有目录");
    if (keyDecision.clearedForUrlChange) {
      onNotice(`${ENDPOINT_KEY_CLEARED_PREFIX} 当前有效存储根目录：${effectivePath}`);
    } else {
      onNotice(`设置已保存。当前有效存储根目录：${effectivePath}（项目 Git 工作区零写入）`);
    }
  };

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;
  const hasSavedOrTypedKey = Boolean(values.endpointApiKey || (typedApiKey && typedApiKey.length > 0));

  return (
    <>
      <SettingsSection
        title="副聊快问执行模式（Side-Ask）"
        info="控制点击「副聊快问」或使用 /side ?问题 时的回答方式。默认采用零网络请求的本地草稿推演模式；无论选择何种模式，副聊内容都不会自动进入主会话上下文。"
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingBottom: 8 }}>
          {SIDE_ASK_MODES.map((mode) => {
            const active = draft.sideAskMode === mode;
            return (
              <Pressable
                key={mode}
                accessibilityRole="button"
                accessibilityLabel={sideAskModeLabel(mode)}
                disabled={saving}
                onPress={() => {
                  setEndpointError("");
                  setDraft((curr) => ({ ...curr, sideAskMode: mode }));
                }}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: active ? theme.colors.accent : theme.colors.border,
                  backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
                }}
              >
                <Text
                  style={{
                    color: active ? theme.colors.accentForeground : theme.colors.foreground,
                    fontSize: fontSm,
                    fontWeight: active ? "700" : "500",
                  }}
                >
                  {sideAskModeLabel(mode)}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <SettingsCard>
          {draft.sideAskMode === "endpoint" ? (
            <>
              <SettingsInput
                key={`url-${revision}`}
                label="轻量 HTTP 接口地址（OpenAI Chat Completions 兼容）"
                hint="例如 http://127.0.0.1:11434/v1/chat/completions；留空时不会发起任何网络请求，直接回退至草稿模式。"
                initialValue={draft.endpointUrl}
                placeholder="http://127.0.0.1:11434/v1/chat/completions"
                error={endpointError || null}
                disabled={saving}
                onChangeText={(endpointUrl: string) =>
                  setDraft((curr) => ({ ...curr, endpointUrl }))
                }
              />
              <SettingsInput
                key={`model-${revision}`}
                label="模型名称"
                hint="发送至 Chat Completions 接口的 model 字段"
                initialValue={draft.endpointModel}
                placeholder="gpt-4o-mini"
                disabled={saving}
                onChangeText={(endpointModel: string) =>
                  setDraft((curr) => ({ ...curr, endpointModel }))
                }
              />
              <SettingsInput
                key={`key-${revision}-${apiKeyEpoch}`}
                label="可选 API Key"
                hint={
                  storageInfo.data?.hasEnvApiKey
                    ? "已检测到宿主机环境变量 SIDE_CHAT_API_KEY（优先使用环境变量，无需在此填写）。掩码输入，不回显已存密钥。"
                    : "掩码输入，不回显已保存的密钥。推荐优先设置宿主机环境变量 SIDE_CHAT_API_KEY；更换接口站点未填新密钥时会自动清除旧密钥。"
                }
                initialValue={typedApiKey ?? ""}
                placeholder={
                  values.endpointApiKey && typedApiKey === null
                    ? "已保存密钥（不回显），输入新密钥可替换"
                    : "未保存（优先读取 SIDE_CHAT_API_KEY）"
                }
                secureTextEntry
                disabled={saving}
                onChangeText={(nextKey: string) => {
                  if (typedApiKey === null && nextKey === "") return;
                  setTypedApiKey(nextKey);
                }}
              />
              <SettingsAction
                label="清空已保存的 API Key"
                hint="清空后点保存生效；不影响宿主机环境变量 SIDE_CHAT_API_KEY"
                actionLabel="清空密钥"
                disabled={saving || (!hasSavedOrTypedKey && typedApiKey !== "")}
                onPress={clearApiKey}
              />
            </>
          ) : null}

          {draft.sideAskMode === "command" ? (
            <SettingsInput
              key={`cmd-${revision}`}
              label="本地命令行助手"
              hint="以非 Shell 子进程安全执行（无命令注入风险）。问题与锚点上下文默认通过 stdin 传入，或在参数中使用 {{prompt}} 占位符。"
              initialValue={draft.localCommand}
              placeholder="例如 ollama run qwen2.5-coder:7b"
              disabled={saving}
              onChangeText={(localCommand: string) =>
                setDraft((curr) => ({ ...curr, localCommand }))
              }
            />
          ) : null}

          <SettingsSwitch
            label="接口或命令不可用时自动降级为草稿模式"
            hint="默认开启。未配置地址、离线或超时时自动生成结构化草稿卡片，绝不中断副聊记录。"
            value={draft.fallbackToScratchpad}
            onValueChange={(fallbackToScratchpad: boolean) =>
              setDraft((curr) => ({ ...curr, fallbackToScratchpad }))
            }
            disabled={saving}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="数据持久化与隔离存储"
        info="副聊线程、引用书签（Quote Jump）与行内批注按工作区及 Agent 会话隔离保存在宿主机私有目录，采用原子写入与严格 ID 校验，绝不写入项目 Git 仓库。"
      >
        <SettingsCard>
          <SettingsInput
            key={`dir-${revision}`}
            label="副聊数据存储目录"
            hint="可选。留空则默认存入守护进程私有目录（PASEO_HOME/side-chat-data/<workspaceKey>/）；自定义须为宿主机专用绝对路径，禁止根目录与 `..` 目录穿越。"
            initialValue={draft.storageDir}
            placeholder="留空使用守护进程默认私有目录"
            error={storageError || null}
            disabled={saving}
            onChangeText={(storageDir: string) =>
              setDraft((curr) => ({ ...curr, storageDir }))
            }
          />
          <SettingsAction
            label="保存设置"
            hint="校验配置合法性并持久化至守护进程插件设置"
            actionLabel={saving ? "保存中…" : "保存"}
            disabled={saving}
            onPress={() => void submit()}
          />
        </SettingsCard>
      </SettingsSection>

      <View style={{ paddingHorizontal: 4, paddingTop: 6, gap: 4 }}>
        {storageInfo.data?.error ? (
          <Text style={{ color: theme.colors.statusWarning, fontSize: fontSm }}>
            已保存目录无效（{storageInfo.data.error}），当前回退默认根目录：{storageInfo.data.baseDir}
          </Text>
        ) : storageInfo.data && !notice ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
            当前有效存储根目录：{storageInfo.data.baseDir}
            {storageInfo.data.isCustom ? "（自定义目录）" : "（默认私有目录）"} · 执行策略：
            {storageInfo.data.sideAskSummary}
          </Text>
        ) : null}

        {endpointError ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: fontBase }}>
            {endpointError}
          </Text>
        ) : null}

        {!storageError && !endpointError && saveError ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: fontBase }}>
            保存失败：{saveError}
          </Text>
        ) : null}

        {!storageError && !endpointError && !saveError && notice ? (
          <Text
            style={{
              color: notice.startsWith(ENDPOINT_KEY_CLEARED_PREFIX)
                ? theme.colors.statusWarning
                : theme.colors.statusSuccess,
              fontSize: fontBase,
            }}
          >
            ✓ {notice}
          </Text>
        ) : null}
      </View>
    </>
  );
}

export function SideChatSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(sideChatSettings);
  const [savedNotice, setSavedNotice] = useState("");

  if (settings.status === "loading") {
    return (
      <SettingsSection title="副聊与引用（Side Chat）">
        <SettingsCard>
          <SettingsRow label="正在读取设置…" />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "invalid") {
    const canReset = "reset" in settings && typeof settings.reset === "function";
    return (
      <SettingsSection title="副聊与引用（Side Chat）">
        <SettingsCard>
          <SettingsRow
            label="设置格式无效（已自动回退至零网络草稿模式）"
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
      <SettingsSection title="副聊与引用（Side Chat）">
        <SettingsCard>
          <SettingsRow label="设置不可用" error={settings.error} />
        </SettingsCard>
      </SettingsSection>
    );
  }

  return (
    <SideChatSettingsForm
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
