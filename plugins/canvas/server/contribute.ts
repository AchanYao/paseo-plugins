import crypto from "node:crypto";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { canvasSettings } from "../shared/contract.js";
import { writeCanvasTransitionHandoff } from "./transition.js";

/**
 * Canvas upgrade transition package (zero writer):
 * - registers no canvas tools, agent hooks, RPC handlers, commands or storage writers;
 * - only reads its own SDK settings scope and writes the root-private handoff snapshot
 *   (two booleans preserving false, validated absolute storageDir, exact settings revision).
 */
export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(canvasSettings);
  const processNonce = `canvas-transition-${crypto.randomUUID()}`;

  const flush = async () => {
    try {
      const read = await settings.read();
      await writeCanvasTransitionHandoff({
        settings:
          read.status === "ready"
            ? { status: "ready", revision: read.revision, values: read.values }
            : { status: "invalid", revision: read.revision, error: read.error },
        processNonce,
      });
    } catch (error) {
      console.error(
        "[canvas] transition handoff snapshot failed:",
        error instanceof Error ? error.message : String(error),
      );
    }
  };

  void flush();
  const offSettings = settings.subscribe(() => flush());

  return async () => {
    offSettings();
    await flush();
  };
}
