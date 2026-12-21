import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
  useSubscription,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  barkNotifyClearLogsRpc,
  barkNotifySettings,
  barkNotifyStatusRpc,
  barkNotifyTestPushRpc,
  barkNotifyWatchLogsSub,
  type BarkNotifySettingsValues,
  type DeliveryLogEntry,
  type SaveBarkNotifySettings,
} from "../shared/contract.js";
import { redactUrl } from "../shared/redact.js";
import {
  CHANNEL_LABELS,
  EVENT_TYPE_LABELS,
  createInitialDraft,
  formatLogTime,
  isSettingsDraftDirty,
  validateAndNormalizeSettingsDraft,
  type SettingsDraftInput,
  type SettingsFieldErrorKey,
} from "./logic.js";

const STATUS_QUERY_KEY = ["bark-notify", "status"] as const;

function DeliveryLogRow({
  entry,
  theme,
  compact,
}: {
  entry: DeliveryLogEntry;
  theme: PluginSurfaceProps["theme"];
  compact: boolean;
}) {
  const isSent = entry.status === "sent";
  const statusColor = isSent ? theme.colors.statusSuccess : theme.colors.statusDanger;
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
  const codeSize = theme.fontSize?.code ?? 12;

  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderLeftColor: statusColor,
        borderLeftWidth: 3,
        borderRadius: 8,
        padding: compact ? 10 : 12,
        gap: 6,
      }}
    >
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: compact ? "flex-start" : "center",
          gap: 6,
        }}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <View
            style={{
              backgroundColor: theme.colors.surface2,
              borderRadius: 4,
              paddingHorizontal: 6,
              paddingVertical: 2,
            }}
          >
            <Text style={{ color: statusColor, fontSize: smSize, fontWeight: "600" }}>
              {isSent ? "已送达" : "投递失败"}
            </Text>
          </View>
          <View
            style={{
              backgroundColor: theme.colors.surface2,
              borderRadius: 4,
              paddingHorizontal: 6,
              paddingVertical: 2,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
              {CHANNEL_LABELS[entry.channel]}
            </Text>
          </View>
          <View
            style={{
              backgroundColor: theme.colors.surface2,
              borderRadius: 4,
              paddingHorizontal: 6,
              paddingVertical: 2,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
              {EVENT_TYPE_LABELS[entry.eventType]}
              {entry.priority === "high" ? " · 高优" : ""}
            </Text>
          </View>
        </View>

        <Text style={{ color: theme.colors.foregroundMuted, fontSize: codeSize }}>
          {entry.latencyMs} ms · {formatLogTime(entry.timestamp)}
        </Text>
      </View>

      <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "500" }}>
        {entry.title}
      </Text>

      <View
        style={{
          flexDirection: compact ? "column" : "row",
          flexWrap: "wrap",
          gap: compact ? 2 : 12,
        }}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: codeSize }}>
          目标：{entry.target}
        </Text>
        {entry.agentTitle || entry.agentId ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            会话：{entry.agentTitle ?? entry.agentId}
          </Text>
        ) : null}
      </View>

      {!isSent && entry.errorReason ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: smSize }}>
          原因：{entry.errorReason}
        </Text>
      ) : null}
    </View>
  );
}

function BarkNotifySettingsForm({
  values,
  revision,
  save,
  saveError,
  saving,
  theme,
  compact,
}: {
  values: BarkNotifySettingsValues;
  revision: string;
  save: SaveBarkNotifySettings;
  saveError: string | null;
  saving: boolean;
  theme: PluginSurfaceProps["theme"];
  compact: boolean;
}) {
  const queryClient = useQueryClient();
  const fetchStatus = useRpc(barkNotifyStatusRpc);
  const sendTestPush = useRpc(barkNotifyTestPushRpc);
  const clearLogsRpc = useRpc(barkNotifyClearLogsRpc);

  const [draft, setDraft] = useState<SettingsDraftInput>(() => createInitialDraft(values));
  const [typedBarkKey, setTypedBarkKey] = useState<string | null>(null);
  const [typedWebhookUrl, setTypedWebhookUrl] = useState<string | null>(null);
  const [secretInputEpoch, setSecretInputEpoch] = useState(0);
  const [formInputEpoch, setFormInputEpoch] = useState(0);
  const [localError, setLocalError] = useState("");
  const [errorField, setErrorField] = useState<SettingsFieldErrorKey | null>(null);
  const [notice, setNotice] = useState("");
  const [noticeTone, setNoticeTone] = useState<"success" | "warning" | "danger">("success");
  const [logNotice, setLogNotice] = useState("");
  const [logError, setLogError] = useState("");
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [autoSavingForTest, setAutoSavingForTest] = useState(false);

  const prevRevisionRef = useRef(revision);
  useEffect(() => {
    if (prevRevisionRef.current === revision) return;
    prevRevisionRef.current = revision;
    setDraft(createInitialDraft(values));
    setTypedBarkKey(null);
    setTypedWebhookUrl(null);
    setLocalError("");
    setErrorField(null);
    setSecretInputEpoch((n) => n + 1);
    setFormInputEpoch((n) => n + 1);
  }, [revision, values]);

  const clearValidationError = () => {
    if (localError) setLocalError("");
    if (errorField) setErrorField(null);
  };

  const statusQuery = useQuery({
    queryKey: [...STATUS_QUERY_KEY, revision] as const,
    queryFn: () => fetchStatus({}),
  });

  const sub = useSubscription(barkNotifyWatchLogsSub, {}, () => {
    void queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY });
  });

  const prevSubStatusRef = useRef(sub.status);
  useEffect(() => {
    if (prevSubStatusRef.current !== "live" && sub.status === "live") {
      void queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY });
    }
    prevSubStatusRef.current = sub.status;
  }, [sub.status, queryClient]);

  const testPushMutation = useMutation({
    mutationFn: () => sendTestPush({}),
  });

  const clearLogsMutation = useMutation({
    mutationFn: () => clearLogsRpc({}),
    onSuccess: async (res) => {
      setLogError("");
      await queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY });
      setLogNotice(`已清空 ${res.cleared} 条投递记录。`);
    },
    onError: (err) => {
      setLogNotice("");
      setLogError(`清空记录失败：${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const isDirty = isSettingsDraftDirty({
    draft,
    values,
    typedBarkKey,
    typedWebhookUrl,
  });

  const discardDraftChanges = () => {
    setDraft(createInitialDraft(values));
    setTypedBarkKey(null);
    setTypedWebhookUrl(null);
    clearValidationError();
    setNotice("");
    setSecretInputEpoch((n) => n + 1);
    setFormInputEpoch((n) => n + 1);
  };

  const persistDraft = async (
    silentSuccessNotice = false,
  ): Promise<{ saved: boolean; warningNotice?: string }> => {
    clearValidationError();
    if (!silentSuccessNotice) {
      setNotice("");
    }
    const validated = validateAndNormalizeSettingsDraft({
      draft,
      previousValues: values,
      typedBarkKey,
      typedWebhookUrl,
    });
    if (!validated.ok) {
      setLocalError(validated.message);
      setErrorField(validated.field);
      return { saved: false };
    }

    const ok = await save(validated.values, revision);
    if (!ok) return { saved: false };

    setDraft(createInitialDraft(validated.values));
    setTypedBarkKey(null);
    setTypedWebhookUrl(null);
    // Only bump input epochs here if the caller/mock did not synchronously advance `revision`
    if (prevRevisionRef.current === revision) {
      setSecretInputEpoch((n) => n + 1);
      setFormInputEpoch((n) => n + 1);
    }
    await queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY });

    if (validated.clearedBarkKeyOnServerChange) {
      const warningText =
        "检测到 Bark 服务器地址变更且未填写新 Key，旧 Bark Key 已自动清除。";
      setNoticeTone("warning");
      setNotice(`已保存。${warningText}`);
      return { saved: true, warningNotice: warningText };
    }

    if (!silentSuccessNotice) {
      setNoticeTone("success");
      setNotice(
        validated.extractedFromFullUrl
          ? "已保存。已从粘贴的完整 Bark 推送链接中自动拆分服务器地址与掩码 Key。"
          : "通知设置已保存，密钥仅以脱敏形式展示且绝不写入日志。",
      );
    }
    return { saved: true };
  };

  const handleTestPush = async () => {
    clearValidationError();
    setNotice("");
    let prependedWarning = "";
    if (isDirty) {
      setAutoSavingForTest(true);
      try {
        const res = await persistDraft(true);
        if (!res.saved) return;
        if (res.warningNotice) prependedWarning = `${res.warningNotice} `;
      } finally {
        setAutoSavingForTest(false);
      }
    }

    try {
      const res = await testPushMutation.mutateAsync();
      await queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY });
      setNoticeTone(res.ok && !prependedWarning ? "success" : res.ok ? "warning" : "danger");
      setNotice(`${prependedWarning}${res.summary}`);
    } catch (err) {
      setNoticeTone("danger");
      setNotice(
        `${prependedWarning}发送测试推送失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const toggleClearBarkKey = () => {
    clearValidationError();
    if (typedBarkKey === "") {
      setTypedBarkKey(null);
      setDraft((curr) => ({ ...curr, enableBark: values.enableBark }));
      setSecretInputEpoch((n) => n + 1);
      setNotice("");
      return;
    }
    setTypedBarkKey("");
    setDraft((curr) => ({ ...curr, enableBark: false }));
    setSecretInputEpoch((n) => n + 1);
  };

  const toggleClearWebhookUrl = () => {
    clearValidationError();
    if (typedWebhookUrl === "") {
      setTypedWebhookUrl(null);
      setDraft((curr) => ({ ...curr, enableWebhook: values.enableWebhook }));
      setSecretInputEpoch((n) => n + 1);
      setNotice("");
      return;
    }
    setTypedWebhookUrl("");
    setDraft((curr) => ({ ...curr, enableWebhook: false }));
    setSecretInputEpoch((n) => n + 1);
  };

  const savedRedactedWebhook = values.webhookUrl ? redactUrl(values.webhookUrl) : null;
  const savedRedactedBark = values.barkKey.trim()
    ? statusQuery.data?.barkRedactedEndpoint ??
      (() => {
        const base = redactUrl(values.barkServerUrl) || "https://api.day.app";
        return base.endsWith("/***") ? base : `${base}/***`;
      })()
    : null;
  const savedBarkConfigured = Boolean(values.barkKey.trim());
  const hostPlatform = statusQuery.data?.platform ?? "unknown";
  const logs = statusQuery.data?.logs ?? [];
  const counts = statusQuery.data?.suppressedCounts;

  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
  const busy = saving || autoSavingForTest || testPushMutation.isPending;

  const barkKeyClearedInDraft = typedBarkKey === "";
  const webhookClearedInDraft = typedWebhookUrl === "";

  const fieldError = (key: SettingsFieldErrorKey): string | null =>
    errorField === key && localError ? localError : null;

  return (
    <View style={{ gap: 16 }}>
      {isDirty ? (
        <View
          style={{
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.accent,
            borderWidth: 1,
            borderRadius: 10,
            padding: compact ? 10 : 12,
            flexDirection: compact ? "column" : "row",
            justifyContent: "space-between",
            alignItems: compact ? "flex-start" : "center",
            gap: 10,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
            存在未保存的通知设置修改，保存后对后续事件立即生效。
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="放弃未保存修改"
              disabled={busy}
              onPress={discardDraftChanges}
              style={{
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: 6,
                paddingHorizontal: compact ? 12 : 10,
                paddingVertical: compact ? 8 : 6,
                opacity: busy ? 0.5 : 1,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>放弃修改</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="立即保存通知设置"
              disabled={busy}
              onPress={() => void persistDraft(false)}
              style={{
                backgroundColor: theme.colors.accent,
                borderRadius: 6,
                paddingHorizontal: compact ? 12 : 10,
                paddingVertical: compact ? 8 : 6,
                opacity: busy ? 0.6 : 1,
              }}
            >
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: smSize,
                  fontWeight: "600",
                }}
              >
                {saving ? "保存中…" : "立即保存"}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      <SettingsSection
        title="通道与密钥配置"
        info="支持 Bark 推送、macOS 原生通知中心与自定义 Webhook 多通道并发提醒。Bark Key 与 Webhook 地址采用单向掩码输入，不在界面或日志中明文回显。"
      >
        <View style={{ gap: 12 }}>
          <SettingsCard>
            <SettingsSwitch
              label="启用 Bark 推送"
              hint={
                barkKeyClearedInDraft
                  ? "已标记清空 Bark Key 并关闭通道（保存后生效）"
                  : typedBarkKey && typedBarkKey.trim().length > 0
                    ? "已输入新 Bark Key（保存后生效）"
                    : savedBarkConfigured
                      ? `已就绪（目标：${savedRedactedBark}）`
                      : "尚未保存 Bark Key；在下方粘贴 Bark Key 或完整推送链接即可自动开启"
              }
              value={draft.enableBark}
              onValueChange={(enableBark: boolean) => {
                clearValidationError();
                setDraft((curr) => ({ ...curr, enableBark }));
              }}
              disabled={busy}
            />
            <SettingsInput
              key={`server-${formInputEpoch}`}
              label="Bark 服务器地址"
              hint="默认 https://api.day.app，也可填写自建 http(s):// 服务器根地址。完整 https://.../<Key> 推送链接请粘贴到下方「Bark Key（掩码保护）」中自动拆分。"
              initialValue={draft.barkServerUrl}
              placeholder="https://api.day.app"
              error={fieldError("barkServerUrl")}
              disabled={busy}
              onChangeText={(barkServerUrl: string) => {
                clearValidationError();
                setDraft((curr) => ({ ...curr, barkServerUrl }));
              }}
            />
            <SettingsInput
              key={`bark-key-${secretInputEpoch}`}
              label="Bark Key（掩码保护）"
              hint="支持直接粘贴设备 Key 或完整 http(s)://.../<Key> 推送链接。不回显已保存的 Key；更换服务器地址且不填新 Key 时会自动清除旧 Key。"
              initialValue={typedBarkKey ?? ""}
              placeholder={
                barkKeyClearedInDraft
                  ? "已标记清空，保存后生效"
                  : savedBarkConfigured
                    ? "已保存 Bark Key，输入新值可替换"
                    : "输入 Bark Key 或 https://api.day.app/<Key>"
              }
              error={fieldError("barkKey")}
              secureTextEntry
              disabled={busy}
              onChangeText={(next: string) => {
                if (typedBarkKey === null && next === "") return;
                clearValidationError();
                setTypedBarkKey(next);
                if (next.trim().length > 0) {
                  setDraft((curr) => (curr.enableBark ? curr : { ...curr, enableBark: true }));
                }
              }}
            />
            {savedBarkConfigured || barkKeyClearedInDraft || Boolean(typedBarkKey) ? (
              <SettingsAction
                label={barkKeyClearedInDraft ? "已标记清空 Bark Key" : "清空 Bark Key"}
                hint={
                  barkKeyClearedInDraft
                    ? "点击撤销可恢复原先已保存的 Bark Key"
                    : "移除已保存的 Bark 设备密钥并关闭 Bark 推送"
                }
                actionLabel={barkKeyClearedInDraft ? "撤销清空" : "清空"}
                disabled={busy}
                onPress={toggleClearBarkKey}
              />
            ) : null}
            <SettingsInput
              key={`bark-group-${formInputEpoch}`}
              label="Bark 通知分组"
              hint="用于 iOS Bark 客户端折叠归类（默认 paseo）。"
              initialValue={draft.barkGroup}
              placeholder="paseo"
              error={fieldError("barkGroup")}
              disabled={busy}
              onChangeText={(barkGroup: string) => {
                clearValidationError();
                setDraft((curr) => ({ ...curr, barkGroup }));
              }}
            />
            <SettingsInput
              key={`bark-sound-${formInputEpoch}`}
              label="Bark 提示音"
              hint="可选，默认 bell；留空则使用手机端默认提示音。"
              initialValue={draft.barkSound}
              placeholder="bell（留空使用默认提示音）"
              error={fieldError("barkSound")}
              disabled={busy}
              onChangeText={(barkSound: string) => {
                clearValidationError();
                setDraft((curr) => ({ ...curr, barkSound }));
              }}
            />
          </SettingsCard>

          <SettingsCard>
            <SettingsSwitch
              label="启用 macOS 原生通知中心"
              hint={
                hostPlatform && hostPlatform !== "unknown" && hostPlatform !== "darwin"
                  ? `当前守护进程运行于 ${hostPlatform}（仅 macOS 宿主机支持 osascript 通知中心）`
                  : "通过无注入风险的 osascript 参数化调用弹出系统横幅通知。"
              }
              value={draft.enableMacos}
              onValueChange={(enableMacos: boolean) => {
                clearValidationError();
                setDraft((curr) => ({ ...curr, enableMacos }));
              }}
              disabled={busy}
            />
          </SettingsCard>

          <SettingsCard>
            <SettingsSwitch
              label="启用自定义 Webhook"
              hint={
                webhookClearedInDraft
                  ? "已标记清空 Webhook 地址并关闭通道（保存后生效）"
                  : typedWebhookUrl && typedWebhookUrl.trim().length > 0
                    ? "已输入新 Webhook 地址（保存后生效）"
                    : savedRedactedWebhook
                      ? `已就绪（目标：${statusQuery.data?.webhookRedactedEndpoint ?? savedRedactedWebhook}）`
                      : "向指定 http(s):// 地址发送 JSON POST（自动拦截 3xx 重定向与云元数据地址，且不外发本机工作目录路径）。"
              }
              value={draft.enableWebhook}
              onValueChange={(enableWebhook: boolean) => {
                clearValidationError();
                setDraft((curr) => ({ ...curr, enableWebhook }));
              }}
              disabled={busy}
            />
            <SettingsInput
              key={`webhook-${secretInputEpoch}`}
              label="自定义 Webhook 地址（掩码保护）"
              hint="掩码输入以保护路径或查询参数中的访问令牌，投递日志仅展示域名脱敏摘要。"
              initialValue={typedWebhookUrl ?? ""}
              placeholder={
                webhookClearedInDraft
                  ? "已标记清空，保存后生效"
                  : savedRedactedWebhook
                    ? "已保存 Webhook 地址，输入新值可替换"
                    : "https://hooks.example.com/notify"
              }
              error={fieldError("webhookUrl")}
              secureTextEntry
              disabled={busy}
              onChangeText={(next: string) => {
                if (typedWebhookUrl === null && next === "") return;
                clearValidationError();
                setTypedWebhookUrl(next);
                if (next.trim().length > 0) {
                  setDraft((curr) =>
                    curr.enableWebhook ? curr : { ...curr, enableWebhook: true },
                  );
                }
              }}
            />
            {savedRedactedWebhook || webhookClearedInDraft || Boolean(typedWebhookUrl) ? (
              <SettingsAction
                label={webhookClearedInDraft ? "已标记清空 Webhook 地址" : "清空 Webhook 地址"}
                hint={
                  webhookClearedInDraft
                    ? "点击撤销可恢复原先已保存的 Webhook 地址"
                    : "移除已保存的 Webhook 地址并关闭 Webhook 通道"
                }
                actionLabel={webhookClearedInDraft ? "撤销清空" : "清空"}
                disabled={busy}
                onPress={toggleClearWebhookUrl}
              />
            ) : null}
          </SettingsCard>
        </View>
      </SettingsSection>

      <SettingsSection
        title="事件过滤与防刷屏策略"
        info="精准订阅 Paseo 生命周期钩子，避免 2 秒短对话、高频连续事件或后台子 Agent 造成通知轰炸。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="权限确认提醒（高优先级）"
            hint="当 Agent 请求工具执行、计划审批或提问时立即唤醒（Bark 自动附带 timeSensitive 时效性级别）。"
            value={draft.notifyOnPermission}
            onValueChange={(notifyOnPermission: boolean) => {
              clearValidationError();
              setDraft((curr) => ({ ...curr, notifyOnPermission }));
            }}
            disabled={busy}
          />
          <SettingsSwitch
            label="对话完成提醒（普通优先级）"
            hint="当 Agent 完成整轮回复且耗时达到下方最短阈值时提醒；用户主动取消的轮次不会误报。"
            value={draft.notifyOnFinished}
            onValueChange={(notifyOnFinished: boolean) => {
              clearValidationError();
              setDraft((curr) => ({ ...curr, notifyOnFinished }));
            }}
            disabled={busy}
          />
          <SettingsSwitch
            label="运行报错提醒（高优先级）"
            hint="当 Agent 轮次异常失败时立即提醒（不受最短耗时阈值限制，错误文本自动脱敏）。"
            value={draft.notifyOnError}
            onValueChange={(notifyOnError: boolean) => {
              clearValidationError();
              setDraft((curr) => ({ ...curr, notifyOnError }));
            }}
            disabled={busy}
          />
          <SettingsSwitch
            label="包含后台与子 Agent 事件"
            hint="默认关闭，自动过滤后台辅助会话与子 Agent，仅提醒主交互会话。"
            value={draft.includeBackgroundAgents}
            onValueChange={(includeBackgroundAgents: boolean) => {
              clearValidationError();
              setDraft((curr) => ({ ...curr, includeBackgroundAgents }));
            }}
            disabled={busy}
          />
          <SettingsInput
            key={`min-dur-${formInputEpoch}`}
            label="对话完成最短耗时阈值（秒）"
            hint="默认 5 秒，过滤 2 秒快速问答防刷屏；填 0 表示所有完成轮次均提醒。"
            initialValue={draft.minTurnDurationText}
            placeholder="5"
            error={fieldError("minTurnDuration")}
            disabled={busy}
            onChangeText={(minTurnDurationText: string) => {
              clearValidationError();
              setDraft((curr) => ({ ...curr, minTurnDurationText }));
            }}
          />
          <SettingsInput
            key={`cooldown-${formInputEpoch}`}
            label="同会话同类事件冷却去重（秒）"
            hint="按 (agentId, eventType) 独立合并冷却期内的重复通知（默认 15 秒，填 0 关闭去重）。"
            initialValue={draft.cooldownText}
            placeholder="15"
            error={fieldError("cooldown")}
            disabled={busy}
            onChangeText={(cooldownText: string) => {
              clearValidationError();
              setDraft((curr) => ({ ...curr, cooldownText }));
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="免打扰时段"
        info="支持跨零点时间窗（如 23:00 至次日 08:00，按守护进程宿主机本地时间计算）。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="启用免打扰时段"
            hint={
              draft.quietHoursEnabled && statusQuery.data?.quietHoursActiveNow
                ? "当前正处于免打扰时段内（普通完成与错误提醒已静音）"
                : !draft.quietHoursEnabled && statusQuery.data?.quietHoursActiveNow
                  ? "已修改为关闭免打扰（点击保存后生效）"
                  : "开启后在指定时段内自动静音常规通知。"
            }
            value={draft.quietHoursEnabled}
            onValueChange={(quietHoursEnabled: boolean) => {
              clearValidationError();
              setDraft((curr) => ({ ...curr, quietHoursEnabled }));
            }}
            disabled={busy}
          />
          <SettingsInput
            key={`q-start-${formInputEpoch}`}
            label="免打扰开始时间（HH:MM）"
            hint="24 小时制，默认 23:00。"
            initialValue={draft.quietHoursStart}
            placeholder="23:00"
            error={fieldError("quietHours")}
            disabled={busy}
            onChangeText={(quietHoursStart: string) => {
              clearValidationError();
              setDraft((curr) => ({ ...curr, quietHoursStart }));
            }}
          />
          <SettingsInput
            key={`q-end-${formInputEpoch}`}
            label="免打扰结束时间（HH:MM）"
            hint="24 小时制，默认 08:00（支持跨午夜时段）。"
            initialValue={draft.quietHoursEnd}
            placeholder="08:00"
            error={fieldError("quietHours")}
            disabled={busy}
            onChangeText={(quietHoursEnd: string) => {
              clearValidationError();
              setDraft((curr) => ({ ...curr, quietHoursEnd }));
            }}
          />
          <SettingsSwitch
            label="免打扰期间仍允许权限确认提醒"
            hint="默认开启，防止关键阻塞审批在夜间被遗漏。"
            value={draft.allowPermissionInQuietHours}
            onValueChange={(allowPermissionInQuietHours: boolean) => {
              clearValidationError();
              setDraft((curr) => ({ ...curr, allowPermissionInQuietHours }));
            }}
            disabled={busy}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="保存与连通性测试">
        <SettingsCard>
          <SettingsAction
            label="保存设置"
            hint={isDirty ? "存在未保存的更改，点击持久化到守护进程配置" : "当前设置已同步，无需重复保存"}
            actionLabel={saving ? "保存中…" : isDirty ? "保存修改" : "已保存"}
            disabled={busy || !isDirty}
            onPress={() => void persistDraft(false)}
          />
          <SettingsAction
            label="发送测试推送"
            hint="不受免打扰与冷却限制；若有未保存修改将先自动校验保存，再向所有已启用通道发送测试通知"
            actionLabel={
              autoSavingForTest
                ? "保存并发送中…"
                : testPushMutation.isPending
                  ? "发送中…"
                  : "发送测试推送"
            }
            disabled={busy}
            onPress={() => void handleTestPush()}
          />
        </SettingsCard>

        {localError || saveError || notice ? (
          <View style={{ paddingHorizontal: 4, paddingTop: 8, gap: 4 }}>
            {localError ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: baseSize }}>
                {localError}
              </Text>
            ) : null}
            {!localError && saveError ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: baseSize }}>
                保存失败：{saveError}
              </Text>
            ) : null}
            {!localError && !saveError && notice ? (
              <Text
                style={{
                  color:
                    noticeTone === "danger"
                      ? theme.colors.statusDanger
                      : noticeTone === "warning"
                        ? theme.colors.statusWarning
                        : theme.colors.statusSuccess,
                  fontSize: baseSize,
                }}
              >
                {notice}
              </Text>
            ) : null}
          </View>
        ) : null}
      </SettingsSection>

      <SettingsSection
        title={`最近投递记录（${logs.length} / 50）`}
        info="仅保存在守护进程内存环形缓冲区中（最多 50 条），所有目标 URL 与错误信息均经过脱敏处理。"
      >
        <View
          style={{
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
            borderWidth: 1,
            borderRadius: 10,
            padding: compact ? 12 : 14,
            gap: 10,
          }}
        >
          <View
            style={{
              flexDirection: compact ? "column" : "row",
              justifyContent: "space-between",
              alignItems: compact ? "flex-start" : "center",
              gap: 8,
            }}
          >
            <View style={{ gap: 4 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Text
                  style={{
                    color:
                      sub.status === "live"
                        ? theme.colors.statusSuccess
                        : sub.status === "error"
                          ? theme.colors.statusWarning
                          : theme.colors.foregroundMuted,
                    fontSize: smSize,
                    fontWeight: "600",
                  }}
                >
                  {sub.status === "live"
                    ? "● 实时日志流已连接"
                    : sub.status === "error"
                      ? "● 实时连接中断（可手动刷新）"
                      : "● 正在连接实时日志流…"}
                </Text>
              </View>
              {counts ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                  防刷屏统计：免打扰拦截 {counts.quietHours} · 冷却去重 {counts.cooldown} · 短对话跳过{" "}
                  {counts.minDuration} · 后台子会话跳过 {counts.background}
                </Text>
              ) : null}
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="刷新投递记录"
                disabled={manualRefreshing || statusQuery.isLoading}
                onPress={() => {
                  setLogNotice("");
                  setLogError("");
                  setManualRefreshing(true);
                  void statusQuery.refetch().finally(() => setManualRefreshing(false));
                }}
                style={{
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.border,
                  borderWidth: 1,
                  borderRadius: 6,
                  paddingHorizontal: compact ? 12 : 10,
                  paddingVertical: compact ? 9 : 6,
                  opacity: manualRefreshing || statusQuery.isLoading ? 0.6 : 1,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
                  {manualRefreshing || statusQuery.isLoading ? "刷新中…" : "刷新"}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="清空投递记录"
                disabled={logs.length === 0 || clearLogsMutation.isPending}
                onPress={() => clearLogsMutation.mutate()}
                style={{
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.border,
                  borderWidth: 1,
                  borderRadius: 6,
                  paddingHorizontal: compact ? 12 : 10,
                  paddingVertical: compact ? 9 : 6,
                  opacity: logs.length === 0 || clearLogsMutation.isPending ? 0.5 : 1,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
                  {clearLogsMutation.isPending ? "清空中…" : "清空记录"}
                </Text>
              </Pressable>
            </View>
          </View>

          {logError ? (
            <Text style={{ color: theme.colors.statusDanger, fontSize: smSize }}>{logError}</Text>
          ) : logNotice ? (
            <Text style={{ color: theme.colors.statusSuccess, fontSize: smSize }}>{logNotice}</Text>
          ) : null}

          {statusQuery.isLoading && !statusQuery.data ? (
            <View style={{ paddingVertical: 16, paddingHorizontal: 8, alignItems: "center" }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: baseSize }}>
                正在读取最近投递记录…
              </Text>
            </View>
          ) : statusQuery.isError && !statusQuery.data ? (
            <View style={{ paddingVertical: 12, paddingHorizontal: 8, gap: 4 }}>
              <Text style={{ color: theme.colors.statusDanger, fontSize: baseSize }}>
                读取投递状态失败：
                {statusQuery.error instanceof Error
                  ? statusQuery.error.message
                  : String(statusQuery.error)}
              </Text>
            </View>
          ) : logs.length === 0 ? (
            <View
              style={{
                paddingVertical: 16,
                paddingHorizontal: 8,
                alignItems: "center",
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: baseSize }}>
                暂无投递记录。点击上方「发送测试推送」可立即验证已启用的通知通道。
              </Text>
            </View>
          ) : (
            <View style={{ gap: 8 }}>
              {logs.map((entry) => (
                <DeliveryLogRow
                  key={entry.id}
                  entry={entry}
                  theme={theme}
                  compact={compact}
                />
              ))}
            </View>
          )}
        </View>
      </SettingsSection>
    </View>
  );
}

export function BarkNotifySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(barkNotifySettings);

  if (settings.status === "loading") {
    return (
      <SettingsSection title="Bark 与多通道通知">
        <SettingsCard>
          <SettingsRow label="正在读取通知设置…" />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "invalid") {
    const canReset = "reset" in settings && typeof settings.reset === "function";
    return (
      <SettingsSection title="Bark 与多通道通知">
        <SettingsCard>
          <SettingsRow
            label="通知设置格式异常（已自动暂停事件推送）"
            hint="配置文件校验未通过，重置将恢复默认通知选项并清空已保存的通道密钥。"
            error={settings.error}
          />
          {canReset ? (
            <SettingsAction
              label="恢复默认设置"
              hint="将设置文档重置为默认初始状态"
              actionLabel={settings.saving ? "重置中…" : "重置"}
              disabled={settings.saving}
              onPress={() => {
                void settings.reset();
              }}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "error") {
    return (
      <SettingsSection title="Bark 与多通道通知">
        <SettingsCard>
          <SettingsRow label="通知设置暂时不可用" error={settings.error} />
        </SettingsCard>
      </SettingsSection>
    );
  }

  return (
    <BarkNotifySettingsForm
      values={settings.values}
      revision={settings.revision}
      save={settings.save}
      saveError={settings.saveError}
      saving={settings.saving}
      theme={theme}
      compact={layout.compact}
    />
  );
}
