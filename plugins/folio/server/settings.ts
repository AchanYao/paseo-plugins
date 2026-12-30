import { AsyncLocalStorage } from "node:async_hooks";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { folioSettings } from "../shared/contract.js";

export function registerFolioSettings(server: Pick<PluginServerContext, "registerSettings">) {
  const reads = new AsyncLocalStorage<{ usedDefaults?: boolean }>();
  const settings = server.registerSettings({
    ...folioSettings,
    schema: z.preprocess((input) => {
      const probe = reads.getStore();
      if (probe) probe.usedDefaults = input !== null && typeof input === "object" && Reflect.ownKeys(input).length === 0;
      return input;
    }, folioSettings.schema),
  });
  return {
    subscribe: settings.subscribe,
    read() {
      // Paseo 0.22.x normalizes stored `values: null` to {} before schema validation.
      // A read may default only a genuinely missing document. A host reset writes
      // full values, so it still reads back normally. Never access the settings file.
      const probe: { usedDefaults?: boolean } = {};
      return reads.run(probe, async () => {
        const state = await settings.read();
        if (state.status === "ready" && (probe.usedDefaults === undefined || (probe.usedDefaults && state.revision !== "missing"))) {
          return { status: "invalid" as const, revision: state.revision, error: "已保存的 Folio 设置无效；升级时请先迁移旧设置。" };
        }
        return state;
      });
    },
  };
}
