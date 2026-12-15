import type {
  ProviderCatalog,
  ProviderConfigState,
  ProviderModel,
  ProviderThinkingOption,
} from "@getpaseo/plugin/server/provider";
import type { AcpConfigChange, AcpConfigureContext } from "@getpaseo/plugin/server/acp";

/**
 * DSH advertises "provider default" as the empty string in `reasoning_effort`.
 * Paseo requires a non-empty option id, so the empty value is published under
 * this id and translated back to the empty ACP value before it reaches DSH.
 */
export const DSH_DEFAULT_THINKING_ID = "provider-default";

function mapThinkingOption(option: ProviderThinkingOption): ProviderThinkingOption {
  return option.id === "" ? { ...option, id: DSH_DEFAULT_THINKING_ID } : option;
}

function mapThinkingId(id: string | undefined): string | undefined {
  return id === "" ? DSH_DEFAULT_THINKING_ID : id;
}

export function normalizeDshCatalog(catalog: ProviderCatalog): ProviderCatalog {
  return {
    ...catalog,
    models: catalog.models.map(normalizeDshModel),
    thinkingOptions: catalog.thinkingOptions?.map(mapThinkingOption),
    defaultThinkingOption: mapThinkingId(catalog.defaultThinkingOption),
  };
}

export function normalizeDshConfigState(state: ProviderConfigState): ProviderConfigState {
  return {
    ...state,
    models: state.models.map(normalizeDshModel),
    thinkingOptions: state.thinkingOptions.map(mapThinkingOption),
    thinkingOption: mapThinkingId(state.thinkingOption),
  };
}

function normalizeDshModel(model: ProviderModel): ProviderModel {
  if (!model.thinkingOptions && model.defaultThinkingOptionId === undefined) return model;
  return {
    ...model,
    thinkingOptions: model.thinkingOptions?.map(mapThinkingOption),
    defaultThinkingOptionId: mapThinkingId(model.defaultThinkingOptionId),
  };
}

/**
 * Returns the remapped default level to DSH as the empty string. Every other
 * level keeps the shim's standard `session/set_config_option` path.
 */
export async function configureDshThinking(
  change: AcpConfigChange,
  context: AcpConfigureContext,
): Promise<"handled" | "pass"> {
  if (change.target !== "thinking" || change.value !== DSH_DEFAULT_THINKING_ID) return "pass";
  await context.config.set("reasoning_effort", "");
  return "handled";
}