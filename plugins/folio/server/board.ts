import type { FolioBoard, FolioBoardScope } from "../shared/contract.js";
import type { FetchLike } from "./probe.js";
import { resolveFolioAccess } from "./access.js";
import { fetchTaskBoard } from "./tasks.js";

export async function loadFolioBoard(input: {
  savedUrl: string;
  savedHealthUrl: string;
  savedToken: string;
  scope?: FolioBoardScope;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  now?: () => Date;
  timeoutMs?: number;
  taskTimeoutMs?: number;
  readFile?: (path: string) => Promise<string>;
  home?: string;
}): Promise<FolioBoard> {
  const access = await resolveFolioAccess({
    savedUrl: input.savedUrl,
    savedHealthUrl: input.savedHealthUrl,
    savedToken: input.savedToken,
    env: input.env,
    fetchImpl: input.fetchImpl,
    now: input.now,
    timeoutMs: input.timeoutMs,
    readFile: input.readFile,
    home: input.home,
  });
  if (!access.ok) return { site: access.site, tasks: access.problem };

  const tasks = await fetchTaskBoard({
    healthUrl: access.site.healthUrl,
    token: access.token,
    scope: input.scope ?? "active",
    fetchImpl: input.fetchImpl,
    timeoutMs: input.taskTimeoutMs,
  });
  return { site: access.site, tasks };
}
