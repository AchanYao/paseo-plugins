import type { PluginServerContext } from "@getpaseo/plugin/server";

/**
 * Retired same-slot placeholder for existing Canvas installations.
 *
 * It deliberately contributes nothing: no settings schema, tools, hooks, RPCs,
 * subscriptions, commands, panels, UI, or storage writes. The plugin ID and
 * package directory stay in place so existing disabled slots keep resolving
 * and upgrading the managed source in place does not delete saved settings.
 * Canvas now lives inside the Folio plugin; settings migration is a separate
 * install-time local command and never runs in this plugin.
 */
export default function retireCanvas(_server: PluginServerContext): () => void {
  return () => {};
}
