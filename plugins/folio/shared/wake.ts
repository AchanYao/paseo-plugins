export const FOLIO_STAGE_LABELS = [
  "folio.task_id",
  "folio.run_id",
  "folio.stage_id",
  "folio.spawn_nonce",
] as const;

export function hasFolioStageLabel(
  labels: Readonly<Record<string, string | undefined>> | null | undefined,
): boolean {
  if (!labels) return false;
  for (const label of FOLIO_STAGE_LABELS) {
    const value = labels[label];
    if (typeof value === "string" && value.trim().length > 0) return true;
  }
  return false;
}
