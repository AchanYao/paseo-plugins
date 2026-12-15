import type { ProviderCatalog, ProviderMode } from "@getpaseo/plugin/server/provider";

/**
 * Paseo metadata for the three DSH permission presets. DSH names them `full`,
 * `write`, and `ask`; the labels stay as DSH advertises them.
 */
const DSH_MODE_METADATA: Readonly<Record<string, Omit<ProviderMode, "id" | "label" | "description">>> = {
  full: { isUnattended: true, icon: "ShieldOff", colorTier: "dangerous" },
  write: { icon: "ShieldAlert", colorTier: "moderate" },
  ask: { icon: "ShieldCheck", colorTier: "safe" },
};

export function enrichDshMode(mode: ProviderMode): ProviderMode {
  const metadata = DSH_MODE_METADATA[mode.id];
  return metadata ? { ...mode, ...metadata } : mode;
}

export function enrichDshModes(modes: readonly ProviderMode[]): ProviderMode[] {
  return modes.map(enrichDshMode);
}

export function enrichDshCatalog(catalog: ProviderCatalog): ProviderCatalog {
  return { ...catalog, modes: enrichDshModes(catalog.modes) };
}