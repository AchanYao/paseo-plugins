export type HostIdentity = { hostId?: string; hostLabel?: string };

type HostDirectoryLike = { self?: { serverId?: unknown; label?: unknown } };
type PaseoWithHosts = { hosts?: { list?: () => Promise<HostDirectoryLike | null | undefined> } };

/** Reads the current host identity from the daemon; failures never block task creation. */
export async function readHostIdentity(paseo: unknown): Promise<HostIdentity> {
  try {
    const hosts = (paseo as PaseoWithHosts | null | undefined)?.hosts;
    if (!hosts || typeof hosts.list !== "function") return {};
    const directory = await hosts.list();
    const hostId = typeof directory?.self?.serverId === "string" ? directory.self.serverId.trim() : "";
    const hostLabel = typeof directory?.self?.label === "string" ? directory.self.label.trim() : "";
    return { ...(hostId ? { hostId } : {}), ...(hostLabel ? { hostLabel } : {}) };
  } catch {
    return {};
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