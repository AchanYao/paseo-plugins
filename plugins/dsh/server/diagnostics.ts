import { basename } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import type {
  ProviderInspection,
  ProviderInstallationContext,
  ProviderLaunch,
  ProviderStatus,
  ProviderStatusRequest,
} from "@getpaseo/plugin/server/provider";

const VERSION_PROBE_TIMEOUT_MS = 5_000;
/** Version probing only makes sense for the packaged CLI, not for a source launcher such as node. */
const DSH_EXECUTABLE = /^dsh(?:\.exe|\.cmd|\.bat)?$/i;

/**
 * Facts a wrong result depends on: which DSH home sessions persist in, which
 * profile the command starts, and whether a model key reached the daemon's
 * environment. Values of credentials are never read back into the diagnostic.
 */
export function describeDshLaunch(launch: ProviderLaunch | undefined): string {
  if (!launch) return "No command is configured for DSH.";
  const lines = [];
  const home = launch.env.DSH_HOME?.trim();
  lines.push(home ? `DSH_HOME: ${home}` : "DSH_HOME: not set (DSH uses its own default home)");
  const profile = profileArgument(launch.args);
  lines.push(profile ? `Profile: ${profile}` : "Profile: --profile acp is missing from the command");
  lines.push(
    launch.env.DEEPSEEK_API_KEY?.trim()
      ? "API key: DEEPSEEK_API_KEY is set"
      : "API key: DEEPSEEK_API_KEY is not set (DSH account credentials may still apply)",
  );
  return lines.join("\n");
}

export async function dshStatus({ launch }: ProviderStatusRequest): Promise<ProviderStatus> {
  if (!launch) {
    return {
      available: false,
      diagnostic: "DSH has no configured command. Set agents.providers.dsh.command to the DSH executable.",
    };
  }
  return { available: true, diagnostic: describeDshLaunch(launch) };
}

/**
 * Reports the packaged DSH version when the launch runs the `dsh` binary.
 * A source launcher (`node --import tsx/esm ...`) or a `--version` that fails or
 * times out still counts as installed: Paseo shows "unknown" instead of a
 * version, and the session itself is not blocked by the probe.
 */
export async function inspectDshInstallation({
  launch,
  signal,
}: ProviderInstallationContext): Promise<ProviderInspection> {
  if (!launch?.resolved) return { status: "not_installed" };
  if (!DSH_EXECUTABLE.test(basename(launch.command))) return { status: "installed" };
  try {
    const { stdout } = await execCommand(launch.command, ["--version"], {
      env: launch.env,
      timeout: VERSION_PROBE_TIMEOUT_MS,
      signal,
    });
    const version = stdout
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return version ? { status: "installed", version } : { status: "installed" };
  } catch {
    return { status: "installed" };
  }
}

function profileArgument(args: readonly string[]): string | undefined {
  const index = args.indexOf("--profile");
  const value = index === -1 ? undefined : args[index + 1]?.trim();
  return value ? value : undefined;
}