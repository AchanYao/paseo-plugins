import { type PluginTimelineItemProps, openExternalUrl } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { FolioTaskCard } from "../shared/contract.js";
import { resolveFolioTaskLink } from "../shared/url.js";
import { attachOutcome, startOutcome, wakeOutcome } from "../shared/create.js";

export type CardTheme = {
  colors: {
    foreground: string;
    foregroundMuted: string;
    surface2: string;
    accent: string;
    accentForeground: string;
    statusSuccess: string;
    statusWarning: string;
    statusDanger: string;
  };
};

export function FolioTaskCardView({
  data,
  theme,
  layout,
}: {
  data: FolioTaskCard;
  theme: CardTheme;
  layout: { compact: boolean };
}) {
  const [openError, setOpenError] = useState("");
  const outcome = startOutcome(data);
  const attach = attachOutcome(data);
  const toneColor = theme.colors[outcome.tone === "success" ? "statusSuccess" : outcome.tone === "danger" ? "statusDanger" : "statusWarning"];
  const target = resolveFolioTaskLink(data.folioUrl, data.taskId);
  const buttonLabel = target.ok && target.kind === "task" ? "打开任务" : "打开 Folio";
  const open = () => {
    if (!target.ok) return;
    setOpenError("");
    openExternalUrl(target.url).catch((error: unknown) => {
      setOpenError(error instanceof Error ? error.message : "无法打开 Folio。");
    });
  };
  return (
    <View
      style={{
        gap: 4,
        padding: layout.compact ? 10 : 12,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
      }}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: layout.compact ? 14 : 15, fontWeight: "600" }}>
        Folio 任务已创建
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }} selectable>
        任务编号 {data.taskId}
      </Text>
      <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }} selectable>
        {data.title}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>项目 {data.projectName || "未命名项目"}</Text>
      <Text style={{ color: toneColor, fontSize: 13 }}>
        启动状态：{outcome.label} · {outcome.detail}
      </Text>
      {attach ? (
        <>
          <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
            阶段关联：{[attach.stageText, attach.modeLabel, attach.skippedText].filter(Boolean).join(" · ")}
          </Text>
          {attach.workflowText ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              流程状态：{attach.workflowText}
            </Text>
          ) : null}
          {attach.warningText ? (
            <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
              标签同步告警：{attach.warningText}
            </Text>
          ) : null}
        </>
      ) : null}
      {data.wakeEnabled !== undefined || data.wakeStatus !== undefined || data.wakeNote ? (() => {
        const wake = wakeOutcome({
          wakeEnabled: data.wakeEnabled,
          wakeStatus: data.wakeStatus,
          wakeNote: data.wakeNote,
        });
        const wakeColor =
          wake.tone === "success"
            ? theme.colors.statusSuccess
            : wake.tone === "warning"
              ? theme.colors.statusWarning
              : theme.colors.foregroundMuted;
        return (
          <Text style={{ color: wakeColor, fontSize: 12 }}>
            完成唤醒：{wake.label} · {wake.detail}
          </Text>
        );
      })() : null}
      {target.ok ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={buttonLabel}
          onPress={open}
          style={{
            alignSelf: "flex-start",
            marginTop: 6,
            paddingVertical: 7,
            paddingHorizontal: 12,
            borderRadius: 8,
            backgroundColor: theme.colors.accent,
          }}
        >
          <Text style={{ color: theme.colors.accentForeground, fontSize: 13, fontWeight: "600" }}>{buttonLabel}</Text>
        </Pressable>
      ) : (
        <Text style={{ color: theme.colors.statusWarning, fontSize: 12, marginTop: 4 }}>
          {target.reason === "unconfigured"
            ? "未配置 Folio 站点地址，无法跳转任务详情。"
            : `Folio 站点地址非法，无法跳转任务详情：${target.message}`}
        </Text>
      )}
      {openError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{openError}</Text> : null}
    </View>
  );
}

export function FolioTaskCardTimeline({ item, theme, layout }: PluginTimelineItemProps<FolioTaskCard>) {
  return (
    <View style={{ paddingVertical: 6 }}>
      <FolioTaskCardView data={item.data} theme={theme} layout={layout} />
    </View>
  );
}
