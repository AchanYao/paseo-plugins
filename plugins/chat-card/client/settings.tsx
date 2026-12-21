import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import {
  chatCardRuntimeStatusRpc,
  chatCardSettings,
  DEFAULT_CHAT_CARD_SETTINGS,
  type ChatCardLayout,
  type ChatCardSettingsValues,
  type ChatCardTheme,
  type SaveChatCardSettings,
} from "../shared/contract.js";
import {
  LAYOUT_OPTIONS,
  THEME_OPTIONS,
  validateChatCardSettings,
} from "../shared/logic.js";

const SCALE_SELECT_OPTIONS = [
  { value: "2", label: "2× 高清（推荐）" },
  { value: "3", label: "3× 超清" },
] as const;

function ChatCardSettingsForm({
  values,
  revision,
  save,
  saveError,
  saving,
  theme,
  notice,
  onNotice,
}: {
  values: ChatCardSettingsValues;
  revision: string;
  save: SaveChatCardSettings;
  saveError: string | null;
  saving: boolean;
  theme: PluginSurfaceProps["theme"];
  notice: string;
  onNotice: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const fetchRuntimeStatus = useRpc(chatCardRuntimeStatusRpc);
  const runtimeQuery = useQuery({
    queryKey: [
      "chat-card",
      "runtime-status",
      revision,
      values.playwrightNodePath,
      values.chromiumExecutablePath,
    ] as const,
    queryFn: () => fetchRuntimeStatus({}),
  });

  const [draft, setDraft] = useState<ChatCardSettingsValues>(values);
  const [fieldError, setFieldError] = useState<{ field: string; message: string } | null>(null);
  const [inputVersion, setInputVersion] = useState(0);
  const mountedRef = useRef(false);

  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    setDraft(values);
    setInputVersion((v) => v + 1);
  }, [
    revision,
    values.defaultTheme,
    values.defaultLayout,
    values.defaultScale,
    values.defaultFooter,
    values.playwrightNodePath,
    values.chromiumExecutablePath,
  ]);

  const submitValues = async (
    target: ChatCardSettingsValues,
    successMessage: string,
    syncDraftOnSuccess = false,
  ) => {
    setFieldError(null);
    onNotice("");
    const check = validateChatCardSettings(target);
    if (!check.ok) {
      setFieldError({ field: check.field, message: check.message });
      return;
    }
    const ok = await save(check.values, revision);
    if (!ok) return;
    if (syncDraftOnSuccess) {
      setDraft(check.values);
      setInputVersion((v) => v + 1);
    }
    await queryClient.invalidateQueries({ queryKey: ["chat-card", "runtime-status"] });
    onNotice(successMessage);
  };

  const handleReset = async () => {
    await submitValues(DEFAULT_CHAT_CARD_SETTINGS, "已恢复默认设置", true);
  };

  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 13;

  return (
    <>
      <SettingsSection
        title="聊天长图（Chat Card）"
        info="配置聊天长图默认样式，以及宿主机无头渲染引擎（Playwright / Chromium）的可选路径覆盖。"
      >
        <SettingsCard>
          <SettingsSelect<ChatCardTheme>
            label="默认主题风格"
            hint="新打开「聊天长图」面板时使用的默认主题。"
            value={draft.defaultTheme}
            options={THEME_OPTIONS}
            disabled={saving}
            onValueChange={(defaultTheme) =>
              setDraft((cur) => ({ ...cur, defaultTheme }))
            }
          />

          <SettingsSelect<ChatCardLayout>
            label="默认画幅排版"
            hint="手机长图适合微信 / 小红书，电脑宽屏适合代码与长文展示。"
            value={draft.defaultLayout}
            options={LAYOUT_OPTIONS}
            disabled={saving}
            onValueChange={(defaultLayout) =>
              setDraft((cur) => ({ ...cur, defaultLayout }))
            }
          />

          <SettingsSelect<"2" | "3">
            label="默认清晰度倍率"
            hint="2× 兼顾清晰度与体积，3× 适合高分屏细节展示。"
            value={String(draft.defaultScale) as "2" | "3"}
            options={SCALE_SELECT_OPTIONS}
            disabled={saving}
            onValueChange={(val) =>
              setDraft((cur) => ({ ...cur, defaultScale: val === "3" ? 3 : 2 }))
            }
          />

          <SettingsInput
            key={`footer-${revision}-${inputVersion}`}
            label="默认页脚署名"
            hint="可选，最多 120 字符。留空时默认不显示页脚。"
            initialValue={draft.defaultFooter}
            placeholder="留空不显示页脚"
            error={fieldError?.field === "defaultFooter" ? fieldError.message : null}
            disabled={saving}
            onChangeText={(defaultFooter: string) =>
              setDraft((cur) => ({ ...cur, defaultFooter }))
            }
          />

          <SettingsInput
            key={`pw-${revision}-${inputVersion}`}
            label="Playwright 模块路径（可选）"
            hint="留空时自动检测 PLAYWRIGHT_NODE_PATH、NODE_PATH 及宿主机已安装的 Playwright。"
            initialValue={draft.playwrightNodePath}
            placeholder="例如：/opt/homebrew/lib/node_modules/playwright"
            error={fieldError?.field === "playwrightNodePath" ? fieldError.message : null}
            disabled={saving}
            onChangeText={(playwrightNodePath: string) =>
              setDraft((cur) => ({ ...cur, playwrightNodePath }))
            }
          />

          <SettingsInput
            key={`chrome-${revision}-${inputVersion}`}
            label="Chromium / Chrome 可执行文件路径（可选）"
            hint="留空时自动检测本地 Chromium 或 Google Chrome。未安装 Playwright 时将自动使用本地无头 Chromium 渲染。"
            initialValue={draft.chromiumExecutablePath}
            placeholder="例如：/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
            error={fieldError?.field === "chromiumExecutablePath" ? fieldError.message : null}
            disabled={saving}
            onChangeText={(chromiumExecutablePath: string) =>
              setDraft((cur) => ({ ...cur, chromiumExecutablePath }))
            }
          />

          <SettingsAction
            label="保存设置"
            hint="校验配置并持久化至当前宿主机插件设置"
            actionLabel={saving ? "保存中…" : "保存"}
            disabled={saving}
            onPress={() => void submitValues(draft, "设置已保存")}
          />

          <SettingsAction
            label="恢复默认设置"
            hint="将主题、画幅、倍率、页脚和路径覆盖全部重置为默认值"
            actionLabel="恢复默认"
            disabled={saving}
            onPress={() => void handleReset()}
          />
        </SettingsCard>
      </SettingsSection>

      <View style={{ paddingHorizontal: 4, paddingTop: 6, gap: 4 }}>
        {runtimeQuery.data ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            渲染引擎：{runtimeQuery.data.engineHint} · 剪贴板：
            {runtimeQuery.data.clipboardSupported ? "macOS PNG 剪贴板可用" : "仅支持复制路径"} ·
            缓存：{runtimeQuery.data.cachedImageCount} 张（{runtimeQuery.data.cacheDir}）
          </Text>
        ) : null}

        {fieldError ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: baseSize }}>
            校验失败：{fieldError.message}
          </Text>
        ) : null}

        {!fieldError && saveError ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: baseSize }}>
            保存失败：{saveError}
          </Text>
        ) : null}

        {!fieldError && !saveError && notice ? (
          <Text style={{ color: theme.colors.statusSuccess, fontSize: baseSize }}>
            ✓ {notice}
          </Text>
        ) : null}
      </View>
    </>
  );
}

export function ChatCardSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(chatCardSettings);
  const [notice, setNotice] = useState("");

  if (settings.status === "loading") {
    return (
      <SettingsSection title="聊天长图（Chat Card）">
        <SettingsCard>
          <SettingsRow label="正在读取设置…" />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "invalid") {
    const canReset = "reset" in settings && typeof settings.reset === "function";
    return (
      <SettingsSection title="聊天长图（Chat Card）">
        <SettingsCard>
          <SettingsRow
            label="设置文件无效，当前将按默认值运行"
            hint={settings.error}
            error={settings.error}
          />
          {canReset ? (
            <SettingsAction
              label="恢复默认设置"
              actionLabel="重置"
              onPress={() => {
                setNotice("");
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
      <SettingsSection title="聊天长图（Chat Card）">
        <SettingsCard>
          <SettingsRow label="设置不可用" error={settings.error} />
        </SettingsCard>
      </SettingsSection>
    );
  }

  return (
    <ChatCardSettingsForm
      values={settings.values}
      revision={settings.revision}
      save={settings.save}
      saveError={settings.saveError}
      saving={settings.saving}
      theme={theme}
      notice={notice}
      onNotice={setNotice}
    />
  );
}
