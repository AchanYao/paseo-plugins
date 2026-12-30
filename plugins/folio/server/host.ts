export type HostIdentity = { hostId?: string; hostLabel?: string };

export const DEFAULT_HOST_IDENTITY_TIMEOUT_MS = 1_500;

type HostDirectoryLike = { self?: { serverId?: unknown; label?: unknown } };
type PaseoWithHosts = { hosts?: { list?: () => Promise<HostDirectoryLike | null | undefined> } };

/** Reads the current host identity from the daemon with a bounded timeout; failures never block task creation. */
export async function readHostIdentity(
  paseo: unknown,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<HostIdentity> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const hosts = (paseo as PaseoWithHosts | null | undefined)?.hosts;
    if (!hosts || typeof hosts.list !== "function") return {};
    if (options?.signal?.aborted) return {};
    const timeoutMs = Math.max(20, options?.timeoutMs ?? DEFAULT_HOST_IDENTITY_TIMEOUT_MS);
    const directory = await Promise.race([
      Promise.resolve(hosts.list()),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        if (options?.signal) {
          onAbort = () => resolve(null);
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
    const hostId = typeof directory?.self?.serverId === "string" ? directory.self.serverId.trim() : "";
    const hostLabel = typeof directory?.self?.label === "string" ? directory.self.label.trim() : "";
    return { ...(hostId ? { hostId } : {}), ...(hostLabel ? { hostLabel } : {}) };
  } catch {
    return {};
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort && options?.signal) {
      options.signal.removeEventListener("abort", onAbort);
    }
  }
}

/** Fills a missing host label from the daemon's self identity when the ids agree. */
export function applyHostIdentity<T extends { hostId?: string; hostLabel?: string }>(input: T, host: HostIdentity): T {
  const hostId = host.hostId?.trim() ?? "";
  const hostLabel = host.hostLabel?.trim() ?? "";
  if (!hostId && !hostLabel) return input;
  const inputHostId = input.hostId?.trim() ?? "";
  if (inputHostId && inputHostId !== hostId) return input;
  const nextHostId = inputHostId || hostId;
  const nextHostLabel = input.hostLabel?.trim() || hostLabel;
  if (nextHostId === (input.hostId ?? "") && nextHostLabel === (input.hostLabel ?? "")) return input;
  return { ...input, hostId: nextHostId || undefined, hostLabel: nextHostLabel || undefined };
}