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
import { Text, View } from "react-native";
import {
  type SaveStudioSettings,
  type StudioSettingsValues,
  studioReviewSettings,
  studioRootsInfoRpc,
} from "../shared/contract.js";
import {
  DEFAULT_DROP_BASE_URL,
  DEFAULT_DROP_ROOT,
  DEFAULT_KITS_ROOT,
  DEFAULT_MAX_BUNDLES,
  DEFAULT_STUDIO_SETTINGS,
  validateStudioSettingsDraft,
} from "../shared/settings.js";

function StudioSettingsForm({
  values,
  revision,
  save,
  reset,
  saveError,
  saving,
  theme,
  notice,
  onNotice,
}: {
  values: StudioSettingsValues;
  revision: string;
  save: SaveStudioSettings;
  reset: () => Promise<boolean>;
  saveError: string | null;
  saving: boolean;
  theme: PluginSurfaceProps["theme"];
  notice: string;
  onNotice: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const fetchRootsInfo = useRpc(studioRootsInfoRpc);
  const rootsInfo = useQuery({
    queryKey: ["studio-review", "roots-info", revision, values.dropRoot, values.kitsRoot] as const,
    queryFn: () => fetchRootsInfo({}),
  });

  const [dropRoot, setDropRoot] = useState(values.dropRoot);
  const [kitsRoot, setKitsRoot] = useState(values.kitsRoot);
  const [dropBaseUrl, setDropBaseUrl] = useState(values.dropBaseUrl);
  const [maxBundlesText, setMaxBundlesText] = useState(String(values.maxBundles));
  const [enableAgentTools, setEnableAgentTools] = useState(values.enableAgentTools);
  const [localError, setLocalError] = useState("");
  const [formEpoch, setFormEpoch] = useState(0);

  useEffect(() => {
    setDropRoot(values.dropRoot);
    setKitsRoot(values.kitsRoot);
    setDropBaseUrl(values.dropBaseUrl);
    setMaxBundlesText(String(values.maxBundles));
    setEnableAgentTools(values.enableAgentTools);
    setFormEpoch((epoch) => epoch + 1);
  }, [
    revision,
    values.dropRoot,
    values.kitsRoot,
    values.dropBaseUrl,
    values.maxBundles,
    values.enableAgentTools,
  ]);

  const submit = async () => {
    setLocalError("");
    onNotice("");
    const check = validateStudioSettingsDraft({
      dropRoot,
      kitsRoot,
      dropBaseUrl,
      maxBundles: maxBundlesText,
      enableAgentTools,
    });
    if (!check.ok) {
      setLocalError(check.message);
      return;
    }
    const ok = await save(check.value, revision);
    if (!ok) return;
    await queryClient.invalidateQueries({ queryKey: ["studio-review"] });
    onNotice("Settings saved. Scan cache invalidated.");
  };

  const handleReset = async () => {
    setLocalError("");
    onNotice("");
    const ok = await reset();
    if (!ok) return;
    setDropRoot(DEFAULT_STUDIO_SETTINGS.dropRoot);
    setKitsRoot(DEFAULT_STUDIO_SETTINGS.kitsRoot);
    setDropBaseUrl(DEFAULT_STUDIO_SETTINGS.dropBaseUrl);
    setMaxBundlesText(String(DEFAULT_STUDIO_SETTINGS.maxBundles));
    setEnableAgentTools(DEFAULT_STUDIO_SETTINGS.enableAgentTools);
    setFormEpoch((epoch) => epoch + 1);
    await queryClient.invalidateQueries({ queryKey: ["studio-review"] });
    onNotice("Settings reset to portable defaults.");
  };

  const fontSm = theme.fontSize?.sm ?? 12;

  return (
    <>
      <SettingsSection
        title="Studio Review"
        info="Configure read-only roots for staged drop previews and content-factory kits. All filesystem reads are strictly confined via realpath checks."
      >
        <SettingsCard>
          <SettingsInput
            key={`drop-${formEpoch}`}
            label="Drop Root Directory"
            hint={`Default: ${DEFAULT_DROP_ROOT}. Supports ~/ expansion or an absolute directory path.`}
            initialValue={dropRoot}
            placeholder={DEFAULT_DROP_ROOT}
            disabled={saving}
            onChangeText={setDropRoot}
          />
          <SettingsInput
            key={`kits-${formEpoch}`}
            label="Content-Factory Kits Root"
            hint={`Default: ${DEFAULT_KITS_ROOT}. Supports ~/ expansion or an absolute directory path.`}
            initialValue={kitsRoot}
            placeholder={DEFAULT_KITS_ROOT}
            disabled={saving}
            onChangeText={setKitsRoot}
          />
          <SettingsInput
            key={`url-${formEpoch}`}
            label="Drop Preview Base URL"
            hint={`Default: ${DEFAULT_DROP_BASE_URL}. Only http:// or https:// URLs without credentials or query strings are allowed.`}
            initialValue={dropBaseUrl}
            placeholder={DEFAULT_DROP_BASE_URL}
            disabled={saving}
            onChangeText={setDropBaseUrl}
          />
          <SettingsInput
            key={`max-${formEpoch}`}
            label="Max Bundles"
            hint={`Integer between 1 and 200 (default ${DEFAULT_MAX_BUNDLES}).`}
            initialValue={maxBundlesText}
            placeholder={String(DEFAULT_MAX_BUNDLES)}
            disabled={saving}
            onChangeText={setMaxBundlesText}
          />
          <SettingsSwitch
            label="Enable Studio Agent Tools"
            hint="Inject studio_list_deliverables and studio_build_review_card into interactive conversations (never injected into background or Folio workflow-stage agents)."
            value={enableAgentTools}
            onValueChange={setEnableAgentTools}
            disabled={saving}
          />
          <SettingsAction
            label="Save Settings"
            hint="Validate paths and preview URL, then save to host plugin configuration."
            actionLabel={saving ? "Saving…" : "Save"}
            disabled={saving}
            onPress={() => void submit()}
          />
          <SettingsAction
            label="Reset to Defaults"
            hint="Restore default dropRoot, kitsRoot, dropBaseUrl, and maxBundles."
            actionLabel="Reset"
            disabled={saving}
            onPress={() => void handleReset()}
          />
        </SettingsCard>
      </SettingsSection>

      <View style={{ paddingHorizontal: 4, paddingTop: 6, gap: 4 }}>
        {rootsInfo.isError ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>
            Unable to inspect host roots: {rootsInfo.error instanceof Error ? rootsInfo.error.message : String(rootsInfo.error)}
          </Text>
        ) : null}

        {rootsInfo.data?.roots.map((root) => (
          <Text
            key={root.source}
            style={{
              color: root.error
                ? theme.colors.statusDanger
                : root.exists
                  ? theme.colors.foregroundMuted
                  : theme.colors.statusWarning,
              fontSize: fontSm,
            }}
          >
            {root.source.toUpperCase()}: {root.resolvedPath ?? root.configured}{" "}
            {root.error ? `(${root.error})` : root.exists ? "(found)" : "(directory not found)"}
          </Text>
        ))}

        {localError ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>{localError}</Text>
        ) : null}

        {!localError && saveError ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>
            Save failed: {saveError}
          </Text>
        ) : null}

        {!localError && !saveError && notice ? (
          <Text style={{ color: theme.colors.statusSuccess, fontSize: fontSm }}>✓ {notice}</Text>
        ) : null}
      </View>
    </>
  );
}

export function StudioSettingsScreen({ theme }: PluginSurfaceProps) {
  const queryClient = useQueryClient();
  const settings = useSettings(studioReviewSettings);
  const [notice, setNotice] = useState("");

  if (settings.status === "loading") {
    return (
      <SettingsSection title="Studio Review">
        <SettingsCard>
          <SettingsRow label="Loading Studio Review settings…" />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "invalid") {
    return (
      <SettingsSection title="Studio Review">
        <SettingsCard>
          <SettingsRow
            label="Stored settings are invalid"
            hint={settings.error}
            error={settings.error}
          />
          <SettingsAction
            label="Reset to Defaults"
            actionLabel={settings.saving ? "Resetting…" : "Reset"}
            disabled={settings.saving}
            onPress={() => {
              setNotice("");
              void settings.reset().then((ok) => {
                if (ok) {
                  void queryClient.invalidateQueries({ queryKey: ["studio-review"] });
                  setNotice("Settings reset to portable defaults.");
                }
              });
            }}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "error") {
    return (
      <SettingsSection title="Studio Review">
        <SettingsCard>
          <SettingsRow label="Settings unavailable" error={settings.error} />
        </SettingsCard>
      </SettingsSection>
    );
  }

  return (
    <StudioSettingsForm
      values={settings.values}
      revision={settings.revision}
      save={settings.save}
      reset={settings.reset}
      saveError={settings.saveError}
      saving={settings.saving}
      theme={theme}
      notice={notice}
      onNotice={setNotice}
    />
  );
}
