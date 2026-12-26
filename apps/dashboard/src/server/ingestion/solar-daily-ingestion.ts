import "server-only";

import { guardSolarDailyCandidates, isRetiredSolarDailySourceEntity, type SolarDailyCandidate, type SolarDailyGuardResult } from "@/domain/solar-daily-guard";
import type { EnergyRepository } from "@/server/db/repositories/energy-repository";

/**
 * Persists solar_energy_daily candidates through the ingestion guard: rejects any
 * row whose source entity is not the currently mapped solar_energy_today entity,
 * and never lets a smaller candidate (e.g. a Recorder `change` computed over a
 * partial-day observation gap) overwrite an already-persisted larger value for the
 * same date. Only accepted rows are written.
 */
export function persistSolarDailyCandidates(
  repository: EnergyRepository,
  subjectId: string,
  expectedSourceEntityIds: ReadonlyArray<string | undefined>,
  candidates: SolarDailyCandidate[],
  collectedAt: string,
): SolarDailyGuardResult {
  // Same shared domain decision the snapshot builder uses: a retired row must
  // never be treated as "the existing value to protect" against Recorder
  // overwrite guarding either.
  const existing = repository.listDaily("xiaomi_home", subjectId, "solar_energy_daily", 366)
    .filter((row) => !isRetiredSolarDailySourceEntity(row.sourceEntityId));
  const existingValueWhByDate = new Map(existing.map((row) => [row.date, row.valueWh]));
  const result = guardSolarDailyCandidates(candidates, expectedSourceEntityIds, existingValueWhByDate);
  if (result.accepted.length > 0) {
    repository.upsertDaily(result.accepted.map((candidate) => ({
      source: "xiaomi_home" as const,
      subjectId,
      metric: "solar_energy_daily" as const,
      sourceEntityId: candidate.sourceEntityId,
      date: candidate.date,
      valueWh: candidate.valueWh,
      chargeCents: null,
      chargeQuality: "missing" as const,
      sourceUpdatedAt: candidate.sourceUpdatedAt,
      collectedAt,
      quality: "ok" as const,
    })));
  }
  return result;
}
