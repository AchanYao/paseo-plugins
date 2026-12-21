import type { PluginServerContext } from "@getpaseo/plugin/server";
import { PromptRolesEventBus } from "./server/events.js";
import { PromptRolesStore, resolvePromptRolesBaseDir } from "./server/storage.js";
import {
  PROMPT_ROLES_METADATA_KEY,
  promptRolesDeletePromptRpc,
  promptRolesDeleteRoleRpc,
  promptRolesGetStateRpc,
  promptRolesResetDefaultsRpc,
  promptRolesSearchAttachmentsRpc,
  promptRolesSetSessionRoleRpc,
  promptRolesSettings,
  promptRolesStorageInfoRpc,
  promptRolesTogglePinPromptRpc,
  promptRolesTogglePinRoleRpc,
  promptRolesUpsertPromptRpc,
  promptRolesUpsertRoleRpc,
  promptRolesWatchSub,
} from "./shared/contract.js";
import {
  formatActiveRoleSystemPrompt,
  isRoleInjectionEligible,
  readRoleMetadataState,
} from "./shared/role-prompt.js";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(promptRolesSettings);
  const events = new PromptRolesEventBus();
  const store = new PromptRolesStore(async () => {
    const read = await settings.read();
    if (read.status !== "ready") {
      return {
        ...resolvePromptRolesBaseDir({ savedStorageDir: "" }),
        error: `插件设置读取失败：${read.error}`,
      };
    }
    return resolvePromptRolesBaseDir({ savedStorageDir: read.values.storageDir });
  });

  server.handle(promptRolesGetStateRpc, async (input) => {
    return store.getState(input.agentId);
  });

  server.handle(promptRolesUpsertPromptRpc, async (input) => {
    const prompt = await store.upsertPrompt(input);
    events.emit({ type: "prompts-updated", updatedAt: prompt.updatedAt });
    return { prompt };
  });

  server.handle(promptRolesDeletePromptRpc, async (input) => {
    const result = await store.deletePrompt(input.id);
    events.emit({ type: "prompts-updated", updatedAt: new Date().toISOString() });
    return result;
  });

  server.handle(promptRolesTogglePinPromptRpc, async (input) => {
    const result = await store.togglePinPrompt(input.id, input.pinned);
    events.emit({ type: "prompts-updated", updatedAt: new Date().toISOString() });
    return result;
  });

  server.handle(promptRolesUpsertRoleRpc, async (input) => {
    const role = await store.upsertRole(input);
    events.emit({ type: "roles-updated", updatedAt: role.updatedAt });
    return { role };
  });

  server.handle(promptRolesDeleteRoleRpc, async (input, context) => {
    const result = await store.deleteRole(input.id);
    if (result.clearedAgentIds.length > 0 && typeof context?.paseo?.agents?.ref === "function") {
      await Promise.all(
        result.clearedAgentIds.map((agentId) =>
          context.paseo.agents
            .ref(agentId)
            .setMetadata({ [PROMPT_ROLES_METADATA_KEY]: null })
            .catch(() => undefined),
        ),
      );
    }
    events.emit({ type: "roles-updated", updatedAt: new Date().toISOString() });
    return {
      deletedId: result.deletedId,
      restoredBuiltin: result.restoredBuiltin,
      clearedSessions: result.clearedSessions,
    };
  });

  server.handle(promptRolesTogglePinRoleRpc, async (input) => {
    const result = await store.togglePinRole(input.id, input.pinned);
    events.emit({ type: "roles-updated", updatedAt: new Date().toISOString() });
    return result;
  });

  server.handle(promptRolesSetSessionRoleRpc, async (input, context) => {
    const result = await store.setSessionRole(input.agentId, input.roleId);
    if (typeof context?.paseo?.agents?.ref === "function") {
      await context.paseo.agents
        .ref(input.agentId)
        .setMetadata({ [PROMPT_ROLES_METADATA_KEY]: input.roleId })
        .catch(() => undefined);
    }
    events.emit({
      type: "session-role-updated",
      agentId: input.agentId,
      updatedAt: new Date().toISOString(),
    });
    return result;
  });

  server.handle(promptRolesResetDefaultsRpc, async (input) => {
    const result = await store.resetDefaults(input.scope);
    events.emit({ type: "reset", updatedAt: new Date().toISOString() });
    return result;
  });

  server.handle(promptRolesStorageInfoRpc, async () => {
    return store.getStorageInfo();
  });

  server.handle(promptRolesSearchAttachmentsRpc, async (input) => {
    const items = await store.searchAttachmentItems(input.query);
    return { items };
  });

  server.handle(promptRolesWatchSub, (input, { push, signal }) => {
    return events.subscribe(input.agentId, (event) => {
      if (signal.aborted) return;
      void push(event).catch((err) => {
        if (!signal.aborted) {
          console.error(
            "[prompt-roles] subscription push failed:",
            err instanceof Error ? err.message : String(err),
          );
        }
      });
    });
  });

  const offOpenHook = server.addHook("agent.open.before", async ({ request }, context) => {
    if (context?.signal?.aborted) return;
    if (!isRoleInjectionEligible(request)) return;

    let injectionEnabled = false;
    try {
      const read = await settings.read();
      injectionEnabled = read.status === "ready" ? read.values.enableSystemPromptInjection : false;
    } catch (err) {
      console.error(
        "[prompt-roles] failed to read settings in agent.open.before; skipping role injection:",
        err instanceof Error ? err.message : String(err),
      );
      return;
    }
    if (!injectionEnabled) return;

    let activeRole = null;
    try {
      const metadataState = readRoleMetadataState(request.metadata);
      activeRole = await store.getActiveRoleForSession(request.agentId, metadataState);
    } catch (err) {
      console.error(
        "[prompt-roles] failed to load active role in agent.open.before:",
        err instanceof Error ? err.message : String(err),
      );
      return;
    }
    if (!activeRole) return;

    return {
      ...request,
      appendSystemPrompt: [
        ...(request.appendSystemPrompt ?? []),
        formatActiveRoleSystemPrompt(activeRole),
      ],
    };
  });

  return () => {
    offOpenHook();
    events.clear();
  };
}
