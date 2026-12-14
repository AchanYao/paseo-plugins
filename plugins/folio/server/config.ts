import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { FOLIO_CONFIG_PATH_ENV } from "../shared/token.js";

const MAX_CONFIG_CHARS = 256 * 1024;

export type ConfigRead =
  | { status: "absent" }
  | { status: "unreadable" }
  | { status: "ok"; value: unknown };

export function personalConfigPath(env: NodeJS.ProcessEnv, home = homedir()): string | null {
  const custom = env[FOLIO_CONFIG_PATH_ENV];
  if (typeof custom === "string" && custom.trim()) return custom.trim();
  if (!home) return null;
  return join(home, ".config", "folio", "config.json");
}

export async function readPersonalConfig(input: {
  env: NodeJS.ProcessEnv;
  home?: string;
  readFile?: (path: string) => Promise<string>;
}): Promise<ConfigRead> {
  const path = personalConfigPath(input.env, input.home ?? homedir());
  if (!path) return { status: "absent" };
  const read = input.readFile ?? ((file: string) => readFile(file, "utf8"));
  let text: string;
  try {
    text = await read(path);
  } catch (error) {
    const missing = !!error && typeof error === "object" && "code" in error && error.code === "ENOENT";
    return missing ? { status: "absent" } : { status: "unreadable" };
  }
  if (text.length > MAX_CONFIG_CHARS) return { status: "unreadable" };
  try {
    return { status: "ok", value: JSON.parse(text) as unknown };
  } catch {
    return { status: "unreadable" };
  }
}
