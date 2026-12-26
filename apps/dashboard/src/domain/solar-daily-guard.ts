export type SolarDailyCandidate = {
  date: string;
  valueWh: number;
  sourceEntityId: string;
  sourceUpdatedAt: string;
};

export type SolarDailyRejectionReason = "source_entity_mismatch" | "recorder_overwrite_guarded";

export type SolarDailyRejection = {
  candidate: SolarDailyCandidate;
  reason: SolarDailyRejectionReason;
};

export type SolarDailyGuardResult = {
  accepted: SolarDailyCandidate[];
  rejected: SolarDailyRejection[];
};

// The long-broken official Xiaomi Home cumulative sensor, permanently stuck at
// 0.01 kWh, was removed from collection/API/UI in commit 6ed9cc2 (see
// migrations/0005_solar_daily_source_purge.sql for the one-time historical
// cleanup). It must never be treated as authoritative for solar_energy_daily
// again, at write time or read time, no matter what else changes.
const RETIRED_SOLAR_DAILY_SOURCE_ENTITY_SUFFIX = "_power_consumption_p_11_1";

/**
 * A source entity is permanently disqualified from ever speaking for
 * solar_energy_daily, independent of whatever is currently configured as the
 * mapped entity. This is a static fact (a denylist of one known-bad pattern),
 * so it is safe to apply at read time against old rows too: unlike the
 * "matches the currently mapped entity" check below, it does not retroactively
 * hide legitimate historical data just because the mapped entity was later
 * re-paired to a different device id.
 *
 * Both the ingestion guard (write time, via isAuthoritativeSolarDailySourceEntity)
 * and the dashboard snapshot builder (read time) share this one implementation
 * so retirement is defined once, not smuggled separately into a repository
 * SQL filter and a guard check that could drift apart.
 */
export function isRetiredSolarDailySourceEntity(sourceEntityId: string): boolean {
  return sourceEntityId.endsWith(RETIRED_SOLAR_DAILY_SOURCE_ENTITY_SUFFIX);
}

/**
 * Write-time authority check: a candidate is only authoritative for
 * solar_energy_daily when it is not on the permanent retirement denylist AND
 * it matches one of the entities currently mapped as speaking for this metric.
 *
 * There is more than one such entity because there is more than one honest
 * route to the same daily series: the Today entity read through Home
 * Assistant's Recorder (which only has what accumulated since that entity was
 * added), and the plug's own cloud daily history republished by the Miot
 * integration (about seven months of it -- see
 * deploy/homeassistant/inverter-daily-history.yaml). Both describe the same
 * physical meter; neither is a substitute for checking that the row came from
 * a *configured* entity rather than any entity at all, which is what this
 * denylist-plus-allowlist still enforces.
 */
export function isAuthoritativeSolarDailySourceEntity(
  sourceEntityId: string,
  expectedSourceEntityIds: ReadonlyArray<string | undefined>,
): boolean {
  if (isRetiredSolarDailySourceEntity(sourceEntityId)) return false;
  return expectedSourceEntityIds.some((expected) => expected !== undefined && sourceEntityId === expected);
}

/**
 * Two independent, real production defects converge on this one guard:
 *
 * 1. A retired/mismatched source entity (e.g. the long-broken official
 *    power_consumption_p_11_1 sensor) must never be accepted into
 *    solar_energy_daily again, even defensively, regardless of what upstream
 *    code paths exist today.
 * 2. A Home Assistant Recorder `change` statistic can legitimately underreport a
 *    day when the entity was only created partway through it (Recorder only
 *    observed the tail of the day). That smaller value must never overwrite a
 *    larger value already persisted for the same date from a direct Today-entity
 *    read.
 */
export function guardSolarDailyCandidates(
  candidates: SolarDailyCandidate[],
  expectedSourceEntityIds: ReadonlyArray<string | undefined>,
  existingValueWhByDate: ReadonlyMap<string, number>,
): SolarDailyGuardResult {
  const accepted: SolarDailyCandidate[] = [];
  const rejected: SolarDailyRejection[] = [];
  for (const candidate of candidates) {
    if (!isAuthoritativeSolarDailySourceEntity(candidate.sourceEntityId, expectedSourceEntityIds)) {
      rejected.push({ candidate, reason: "source_entity_mismatch" });
      continue;
    }
    const existingValueWh = existingValueWhByDate.get(candidate.date);
    if (existingValueWh !== undefined && candidate.valueWh < existingValueWh) {
      rejected.push({ candidate, reason: "recorder_overwrite_guarded" });
      continue;
    }
    accepted.push(candidate);
  }
  return { accepted, rejected };
}
