import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { chiefOfStaffSettings } from "../shared/contract.js";
import { resolveTypography } from "./presentation.js";

const STALLED_OPTIONS = [
  { label: "5 分钟", value: "5" },
  { label: "10 分钟", value: "10" },
  { label: "15 分钟（默认）", value: "15" },
  { label: "30 分钟", value: "30" },
  { label: "60 分钟", value: "60" },
] as const;

export function ChiefOfStaffSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(chiefOfStaffSettings);
  const [savedHint, setSavedHint] = useState<string | null>(null);
  const typo = useMemo(() => resolveTypography(theme, layout.compact), [theme, layout.compact]);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        screen: { flex: 1, backgroundColor: theme.colors.surface0 },
        content: { padding: layout.compact ? 14 : 24, gap: 16 },
        info: { color: theme.colors.statusSuccess, fontSize: typo.sm },
        error: { color: theme.colors.statusDanger, fontSize: typo.sm },
      }),
    [theme, layout.compact, typo],
  );

  if (settings.status === "loading") {
    return (
      <View style={[styles.screen, styles.content]}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: typo.base }}>
          正在读取幕僚长设置…
        </Text>
      </View>
    );
  }

  if (settings.status === "error" || settings.status === "invalid") {
    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <Text style={styles.error}>设置读取异常：{settings.error}</Text>
        {settings.status === "invalid" ? (
          <SettingsSection title="恢复设置">
            <SettingsCard>
              <SettingsAction
                label="配置文件格式无效"
                hint="重置为默认配置以恢复幕僚长工具与分诊设置。"
                actionLabel="恢复默认设置"
                disabled={settings.saving}
                onPress={() => void settings.reset()}
              />
            </SettingsCard>
          </SettingsSection>
        ) : null}
      </ScrollView>
    );
  }

  const { values, revision } = settings;

  const update = async (patch: Partial<typeof values>) => {
    setSavedHint(null);
    const ok = await settings.save({ ...values, ...patch }, revision);
    if (ok) {
      setSavedHint("设置已保存。");
    }
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <SettingsSection title="Agent 工具与战情采集">
        <SettingsCard>
          <SettingsSwitch
            label="启用 cos_fleet_brief 只读工具"
            hint="向普通交互式会话注入只读舰队态势简报工具；后台助手与 Folio 阶段会话始终不注入。"
            value={values.enableAgentTools}
            disabled={settings.saving}
            onValueChange={(next) => void update({ enableAgentTools: next })}
          />
          <SettingsSelect
            label="卡死阻塞判定阈值"
            hint="运行中的会话超过该时长无任何新动态时，自动归入「报错阻塞」分桶提醒人工介入。"
            value={String(values.stalledThresholdMinutes)}
            options={STALLED_OPTIONS}
            disabled={settings.saving}
            onValueChange={(next) =>
              void update({ stalledThresholdMinutes: Number.parseInt(next, 10) || 15 })
            }
          />
          <SettingsSwitch
            label="在舰队列表中包含后台助手会话"
            hint="默认隐藏 background 辅助会话，开启后可在幕僚长视图中一并审计。"
            value={values.includeBackground}
            disabled={settings.saving}
            onValueChange={(next) => void update({ includeBackground: next })}
          />
          <SettingsRow
            label="只读安全边界"
            hint="幕僚长插件仅读取会话列表、工作区元信息与最新回合摘要，不修改代码、不自动审批权限、不向 Agent 自动发消息。"
          />
        </SettingsCard>
      </SettingsSection>

      {savedHint ? <Text style={styles.info}>{savedHint}</Text> : null}
      {settings.saveError ? <Text style={styles.error}>保存失败：{settings.saveError}</Text> : null}
    </ScrollView>
  );
}
