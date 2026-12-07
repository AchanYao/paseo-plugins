import {
  type PluginScreenProps,
  type PluginSidebarItemProps,
  openExternalUrl,
  useRpc,
} from "@getpaseo/plugin/client";
import { SidebarRow, copyText } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { folioStatusRpc } from "../shared/contract.js";
import { openEnabledForStatus, siteModeLabel, statusColor, statusLabel } from "./presentation.js";

export function FolioScreen({ theme, layout }: PluginScreenProps) {
  const status = useRpc(folioStatusRpc);
  const [openError, setOpenError] = useState("");
  const [copyError, setCopyError] = useState("");
  const query = useQuery({
    queryKey: ["folio", "status"],
    queryFn: () => status({}),
    retry: false,
    refetchInterval: 8_000,
  });
  const styles = useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      content: { padding: layout.compact ? 16 : 24, gap: layout.compact ? 12 : 16 },
      title: { color: theme.colors.foreground, fontSize: layout.compact ? 20 : 24, fontWeight: "600" as const },
      row: { gap: 2 },
      label: { color: theme.colors.foregroundMuted, fontSize: 12 },
      value: { color: theme.colors.foreground, fontSize: 14 },
      actions: { flexDirection: "row" as const, gap: 8, marginTop: 8 },
      button: {
        alignSelf: "flex-start" as const,
        paddingVertical: 8,
        paddingHorizontal: 14,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      secondary: { backgroundColor: theme.colors.surface2 },
      buttonText: { color: theme.colors.accentForeground, fontSize: 14, fontWeight: "600" as const },
      secondaryText: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600" as const },
      error: { color: theme.colors.statusDanger, fontSize: 14 },
      hint: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 },
    }),
    [theme, layout.compact],
  );

  const data = query.data;
  const canOpen = data ? openEnabledForStatus(data) : false;
  const open = () => {
    if (!data || !canOpen) return;
    setOpenError("");
    openExternalUrl(data.url).catch((error: unknown) => {
      setOpenError(error instanceof Error ? error.message : "无法打开 Folio。");
    });
  };
  const copy = () => {
    if (!data || !canOpen) return;
    setCopyError("");
    copyText(data.url).catch((error: unknown) => {
      setCopyError(error instanceof Error ? error.message : "无法复制地址。");
    });
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.title}>Folio</Text>
      {query.isError ? <Text style={styles.error}>无法读取 Folio 状态：{String(query.error)}</Text> : null}
      {!data && !query.isError ? <Text style={styles.hint}>正在读取状态…</Text> : null}
      {data ? (
        <>
          <View style={styles.row}>
            <Text style={styles.label}>状态</Text>
            <Text style={[styles.value, { color: theme.colors[statusColor(data.state)] }]}>{statusLabel(data.state)}</Text>
          </View>
          {data.message ? <Text style={styles.error}>{data.message}</Text> : null}
          <View style={styles.row}>
            <Text style={styles.label}>Folio 地址</Text>
            <Text style={styles.value} selectable>
              {data.url || "地址无效"}
            </Text>
          </View>
          {data.healthUrl && data.healthUrl !== data.url ? (
            <View style={styles.row}>
              <Text style={styles.label}>探测地址</Text>
              <Text style={styles.value} selectable>
                {data.healthUrl}
              </Text>
            </View>
          ) : null}
          {data.state === "online" && data.demo !== null ? (
            <View style={styles.row}>
              <Text style={styles.label}>站点模式</Text>
              <Text style={styles.value}>{siteModeLabel(data.demo)}</Text>
            </View>
          ) : null}
          {data.state === "online" && data.sdk ? (
            <View style={styles.row}>
              <Text style={styles.label}>SDK</Text>
              <Text style={styles.value}>{data.sdk}</Text>
            </View>
          ) : null}
          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="打开 Folio"
              disabled={!canOpen}
              onPress={open}
              style={[styles.button, !canOpen ? { opacity: 0.5 } : null]}
            >
              <Text style={styles.buttonText}>打开 Folio</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="复制地址"
              disabled={!canOpen}
              onPress={copy}
              style={[styles.button, styles.secondary, !canOpen ? { opacity: 0.5 } : null]}
            >
              <Text style={styles.secondaryText}>复制地址</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="刷新状态"
              onPress={() => void query.refetch()}
              style={[styles.button, styles.secondary]}
            >
              <Text style={styles.secondaryText}>刷新状态</Text>
            </Pressable>
          </View>
          {openError ? <Text style={styles.error}>{openError}</Text> : null}
          {copyError ? <Text style={styles.error}>{copyError}</Text> : null}
          <Text style={styles.hint}>
            Folio 由你独立启动（folio start 或容器）。这个插件不启动、不停止、也不托管 Folio 进程。
          </Text>
          <Text style={styles.hint}>
            手机或远程客户端访问不了 127.0.0.1。请在插件设置里改成可访问的 HTTPS 地址；如果守护进程访问不了那个地址，再单独填写健康检查地址。
          </Text>
        </>
      ) : null}
    </ScrollView>
  );
}

export function FolioSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="NotebookPen"
      label="Folio"
      active={currentScreen?.screenId === "folio"}
      onPress={() => openScreen({ screenId: "folio" })}
    />
  );
}
