import { useSettings } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { folioSettings } from "../shared/contract.js";
import { buildSiteSaveValues, SITE_TOKEN_CLEARED, nextSavedToken } from "../shared/site-change.js";
import { validateSettingsDraft } from "../shared/url.js";

export function SiteForm({
  theme,
  layout,
  onSaved,
  variant = "default",
  onClose,
}: {
  theme: {
    colors: {
      foreground: string;
      foregroundMuted: string;
      surface0?: string;
      surface1?: string;
      surface2: string;
      border?: string;
      accent: string;
      accentForeground: string;
      statusDanger: string;
      statusSuccess: string;
      statusWarning: string;
    };
  };
  layout: { compact: boolean };
  onSaved: () => void;
  variant?: "default" | "inline";
  onClose?: () => void;
}) {
  const settings = useSettings(folioSettings);
  const ready = settings.status === "ready" ? settings : null;
  const [url, setUrl] = useState(ready?.values.url ?? "");
  const [healthUrl, setHealthUrl] = useState(ready?.values.healthUrl ?? "");
  const [seenRevision, setSeenRevision] = useState(ready?.revision ?? "");
  const [typedToken, setTypedToken] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [localError, setLocalError] = useState("");
  if (ready && ready.revision !== seenRevision) {
    setSeenRevision(ready.revision);
    setUrl(ready.values.url);
    setHealthUrl(ready.values.healthUrl);
  }
  const isInline = variant === "inline" && !layout.compact;
  const field = {
    color: theme.colors.foreground,
    backgroundColor: isInline ? (theme.colors.surface0 ?? theme.colors.surface2) : theme.colors.surface2,
    borderWidth: theme.colors.border ? 1 : 0,
    borderColor: theme.colors.border ?? "transparent",
    paddingHorizontal: 10,
    paddingVertical: layout.compact ? 10 : isInline ? 6 : 10,
    borderRadius: 6,
    fontSize: 13,
    minHeight: layout.compact ? 44 : 34,
  };

  if (settings.status === "loading") return <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>正在读取站点设置…</Text>;
  if (settings.status !== "ready") {
    return <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{settings.error}</Text>;
  }

  const save = async () => {
    setNotice("");
    setLocalError("");
    const parsed = validateSettingsDraft({ url, healthUrl, token: typedToken ?? "" });
    if (!parsed.ok) {
      setLocalError(parsed.message);
      return;
    }
    const decision = nextSavedToken({
      previousUrl: settings.values.url,
      nextUrl: parsed.url,
      previousHealthUrl: settings.values.healthUrl,
      nextHealthUrl: parsed.healthUrl,
      previousToken: settings.values.token,
      typedToken: parsed.token,
      tokenEdited: typedToken !== null,
    });
    const saved = await settings.save(
      { ...settings.values, ...buildSiteSaveValues({
        url: parsed.url,
        healthUrl: parsed.healthUrl,
        token: decision.token,
        previous: settings.values,
      }) },
      settings.revision,
    );
    if (!saved) return;
    setTypedToken(null);
    setNotice(decision.cleared ? SITE_TOKEN_CLEARED : "已保存，正在读取该站点。");
    onSaved();
  };

  if (isInline) {
    return (
      <View
        style={{
          gap: 6,
          paddingHorizontal: 16,
          paddingVertical: 10,
          backgroundColor: theme.colors.surface1 ?? theme.colors.surface2,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border ?? theme.colors.surface2,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 8, flexWrap: "wrap" }}>
          <View style={{ flex: 1.4, minWidth: 200, gap: 4 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>Folio 站点地址</Text>
            <TextInput
              value={url}
              onChangeText={setUrl}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="http://127.0.0.1:47321"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={field}
            />
          </View>
          <View style={{ flex: 1, minWidth: 160, gap: 4 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>探测地址（可选）</Text>
            <TextInput
              value={healthUrl}
              onChangeText={setHealthUrl}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="留空则与站点地址一致"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={field}
            />
          </View>
          <View style={{ flex: 1.2, minWidth: 180, gap: 4 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>访问令牌（admin，不回显）</Text>
            <TextInput
              value={typedToken ?? ""}
              onChangeText={setTypedToken}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
              placeholder={settings.values.token ? "已保存令牌，输入新令牌可替换" : "可选：访问令牌"}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={field}
            />
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="保存并刷新"
              disabled={settings.saving}
              onPress={() => void save()}
              style={{
                paddingVertical: 7,
                paddingHorizontal: 14,
                minHeight: 34,
                justifyContent: "center",
                borderRadius: 6,
                backgroundColor: theme.colors.accent,
              }}
            >
              <Text style={{ color: theme.colors.accentForeground, fontSize: 13, fontWeight: "600" }}>
                {settings.saving ? "保存中…" : "保存并刷新"}
              </Text>
            </Pressable>
            {onClose ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="收起站点表单"
                onPress={onClose}
                style={{
                  paddingVertical: 7,
                  paddingHorizontal: 12,
                  minHeight: 34,
                  justifyContent: "center",
                  borderRadius: 6,
                  backgroundColor: theme.colors.surface0 ?? theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: theme.colors.border ?? theme.colors.surface2,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>收起</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
        {localError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{localError}</Text> : null}
        {!localError && settings.saveError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>保存失败：{settings.saveError}</Text> : null}
        {!localError && !settings.saveError && notice ? (
          <Text style={{ color: notice === SITE_TOKEN_CLEARED ? theme.colors.statusWarning : theme.colors.statusSuccess, fontSize: 12 }}>
            {notice}
          </Text>
        ) : null}
      </View>
    );
  }

  return (
    <View style={{ gap: 8 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>指定站点</Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
        填写任意 http:// 或 https:// Folio 站点。留空则使用环境变量或本机 Folio 配置，最后才是默认本机地址。更换站点时如果没有填写新令牌，会清掉旧站点已保存的令牌。令牌是 Folio admin 权限；Paseo 0.19.1 没有只写密钥存储，连上这个守护进程的客户端可以经设置读回。
      </Text>
      <TextInput
        value={url}
        onChangeText={setUrl}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="https://folio.example"
        placeholderTextColor={theme.colors.foregroundMuted}
        style={field}
      />
      <TextInput
        value={healthUrl}
        onChangeText={setHealthUrl}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="可选：探测地址，留空则与站点相同"
        placeholderTextColor={theme.colors.foregroundMuted}
        style={field}
      />
      <TextInput
        value={typedToken ?? ""}
        onChangeText={setTypedToken}
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry
        placeholder={settings.values.token ? "已保存令牌，输入新令牌可替换" : "可选：访问令牌"}
        placeholderTextColor={theme.colors.foregroundMuted}
        style={field}
      />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Pressable accessibilityRole="button" accessibilityLabel="保存并刷新" disabled={settings.saving} onPress={() => void save()} style={{ paddingVertical: 8, paddingHorizontal: 14, minHeight: layout.compact ? 44 : undefined, justifyContent: "center", borderRadius: 8, backgroundColor: theme.colors.accent }}>
          <Text style={{ color: theme.colors.accentForeground, fontSize: 14, fontWeight: "600" }}>{settings.saving ? "保存中…" : "保存并刷新"}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="清空令牌"
          onPress={() => setTypedToken("")}
          style={{ paddingVertical: 8, paddingHorizontal: 14, minHeight: layout.compact ? 44 : undefined, justifyContent: "center", borderRadius: 8, backgroundColor: theme.colors.surface2 }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>清空令牌</Text>
        </Pressable>
        {onClose ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="收起"
            onPress={onClose}
            style={{ paddingVertical: 8, paddingHorizontal: 14, minHeight: layout.compact ? 44 : undefined, justifyContent: "center", borderRadius: 8, backgroundColor: theme.colors.surface2 }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>收起</Text>
          </Pressable>
        ) : null}
      </View>
      {localError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{localError}</Text> : null}
      {!localError && settings.saveError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>保存失败：{settings.saveError}</Text> : null}
      {!localError && !settings.saveError && notice ? <Text style={{ color: notice === SITE_TOKEN_CLEARED ? theme.colors.statusWarning : theme.colors.statusSuccess, fontSize: 13 }}>{notice}</Text> : null}
    </View>
  );
}
