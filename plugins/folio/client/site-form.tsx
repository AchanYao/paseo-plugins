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
}: {
  theme: { colors: { foreground: string; foregroundMuted: string; surface2: string; accent: string; accentForeground: string; statusDanger: string; statusSuccess: string; statusWarning: string } };
  layout: { compact: boolean };
  onSaved: () => void;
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
  const field = {
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface2,
    paddingHorizontal: 12,
    paddingVertical: layout.compact ? 8 : 10,
    borderRadius: 8,
    fontSize: 14,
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
      buildSiteSaveValues({
        url: parsed.url,
        healthUrl: parsed.healthUrl,
        token: decision.token,
        previous: settings.values,
      }),
      settings.revision,
    );
    if (!saved) return;
    setTypedToken(null);
    setNotice(decision.cleared ? SITE_TOKEN_CLEARED : "已保存，正在读取该站点。");
    onSaved();
  };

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
        <Pressable accessibilityRole="button" accessibilityLabel="保存并刷新" disabled={settings.saving} onPress={() => void save()} style={{ paddingVertical: 8, paddingHorizontal: 14, borderRadius: 8, backgroundColor: theme.colors.accent }}>
          <Text style={{ color: theme.colors.accentForeground, fontSize: 14, fontWeight: "600" }}>{settings.saving ? "保存中…" : "保存并刷新"}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="清空令牌"
          onPress={() => setTypedToken("")}
          style={{ paddingVertical: 8, paddingHorizontal: 14, borderRadius: 8, backgroundColor: theme.colors.surface2 }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>清空令牌</Text>
        </Pressable>
      </View>
      {localError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{localError}</Text> : null}
      {!localError && settings.saveError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>保存失败：{settings.saveError}</Text> : null}
      {!localError && !settings.saveError && notice ? <Text style={{ color: notice === SITE_TOKEN_CLEARED ? theme.colors.statusWarning : theme.colors.statusSuccess, fontSize: 13 }}>{notice}</Text> : null}
    </View>
  );
}
