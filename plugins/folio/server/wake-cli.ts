import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { hasFolioStageLabel } from "../shared/wake.js";

export type CliWakeResult =
  | { status: "sent" }
  | { status: "skipped_archived" }
  | { status: "skipped_missing" }
  | { status: "skipped_ineligible" }
  | { status: "retry"; error: string };

export type ExecCommandLike = (
  command: string,
  args: string[],
  options?: { timeout?: number; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>;

const CLI_LIST_MAX_BUFFER = 32 * 1024 * 1024;

function extractErrorText(error: unknown): string {
  if (!error || typeof error !== "object") return String(error);
  const record = error as { message?: unknown; stderr?: unknown; stdout?: unknown };
  const parts = [record.stderr, record.stdout, record.message]
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
  return parts.join(" | ");
}

function isMissingAgentMessage(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("not found") ||
    lower.includes("unknown agent") ||
    lower.includes("no such agent") ||
    lower.includes("does not exist") ||
    lower.includes("找不到") ||
    lower.includes("不存在")
  );
}

function isArchivedAgentMessage(text: string): boolean {
  const lower = text.toLowerCase();
  return lower.includes("archived") || lower.includes("已归档");
}

function extractLabels(raw: unknown): Record<string, string> {
  const labels: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return labels;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") labels[k] = v;
  }
  return labels;
}

export type CliAgentSnapshot = {
  id: string;
  archivedAt: string | null;
  background: boolean;
  labels: Record<string, string>;
};

/**
 * Parses `paseo agent ls -a -g --json` (array of camelCase agent rows containing `id`,
 * `archivedAt`, `background`, and `labels`) and matches `sourceAgentId` strictly by exact id.
 * Note: `paseo agent inspect --json` emits PascalCase without `labels`/`background` on 0.22.1.
 */
export function findCliAgentInList(
  stdout: string,
  sourceAgentId: string,
): { ok: true; agent: CliAgentSnapshot | null } | { ok: false } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false };
  }
  if (!Array.isArray(parsed)) return { ok: false };

  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (record.id !== sourceAgentId) continue;
    return {
      ok: true,
      agent: {
        id: sourceAgentId,
        archivedAt:
          typeof record.archivedAt === "string" && record.archivedAt.trim().length > 0
            ? record.archivedAt.trim()
            : null,
        background: record.background === true,
        labels: extractLabels(record.labels),
      },
    };
  }
  return { ok: true, agent: null };
}

/**
 * Headless cold-restart fallback when no PaseoApi has been captured in the plugin subprocess yet.
 * Uses `execCommand("paseo", ...)` with no shell and a temporary UTF-8 prompt file (Windows-safe).
 *
 * Known boundary: Paseo CLI `agent send` (0.22.1) does not accept `--message-id`, so a crash
 * strictly between `agent send` exit 0 and `wake-watches.json` rename could cause a duplicate wake
 * on restart; the primary SDK path passes deterministic `messageId` to avoid this.
 */
export async function deliverViaPaseoCli(input: {
  sourceAgentId: string;
  message: string;
  paseoHome?: string;
  execImpl?: ExecCommandLike;
  tempDir?: string;
}): Promise<CliWakeResult> {
  const sourceAgentId = input.sourceAgentId.trim();
  if (!sourceAgentId || sourceAgentId.startsWith("-")) {
    return { status: "skipped_missing" };
  }

  const execImpl = input.execImpl ?? execCommand;
  const home = input.paseoHome?.trim() ?? "";
  const homeArgs = home ? ["--home", home] : [];

  let listStdout: string;
  try {
    const listed = await execImpl("paseo", ["agent", "ls", "-a", "-g", "--json", ...homeArgs], {
      timeout: 20_000,
      maxBuffer: CLI_LIST_MAX_BUFFER,
    });
    listStdout = listed.stdout;
  } catch (error) {
    const text = extractErrorText(error);
    return { status: "retry", error: text || "CLI ls 失败。" };
  }

  const lookup = findCliAgentInList(listStdout, sourceAgentId);
  if (!lookup.ok) {
    return { status: "retry", error: "CLI ls 返回了无法解析的 JSON。" };
  }
  if (!lookup.agent) return { status: "skipped_missing" };
  if (lookup.agent.archivedAt) return { status: "skipped_archived" };
  if (lookup.agent.background || hasFolioStageLabel(lookup.agent.labels)) {
    return { status: "skipped_ineligible" };
  }

  const dir = input.tempDir ?? os.tmpdir();
  const promptFile = path.join(dir, `folio-wake-${process.pid}-${crypto.randomBytes(6).toString("hex")}.txt`);
  try {
    await fs.writeFile(promptFile, input.message, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await execImpl(
      "paseo",
      ["agent", "send", "--behavior", "queue", "--no-wait", "--prompt-file", promptFile, sourceAgentId, ...homeArgs],
      { timeout: 15_000, maxBuffer: 512 * 1024 },
    );
    return { status: "sent" };
  } catch (error) {
    const text = extractErrorText(error);
    if (isMissingAgentMessage(text)) return { status: "skipped_missing" };
    if (isArchivedAgentMessage(text)) return { status: "skipped_archived" };
    return { status: "retry", error: text || "CLI send 失败。" };
  } finally {
    await fs.rm(promptFile, { force: true }).catch(() => undefined);
  }
}
