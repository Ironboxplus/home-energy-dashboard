// Pure classification/ranking logic for a single refresh cycle's per-metric
// outcomes (PLAN_UI_FIX_2 §6.2, §9.1). Deliberately has no dependency on the
// Home Assistant client or its error classes -- refresh-energy-data.ts does
// the instanceof dispatch from a real caught error to one of the
// MetricOutcomeErrorKind values below, and everything past that point is a
// pure function, testable without a live HA connection.
//
// "upstream said it doesn't know" and "the value is genuinely bad" are
// different facts and must not share a status:
//   updated          - got a usable value
//   empty            - parsed, but no rows
//   not_configured   - this optional entity isn't in the entity map at all
//   unknown_upstream - HA's own state string is unknown/unavailable/empty
//   unavailable      - Home Assistant itself could not be reached
//   invalid          - a value was present and still failed to parse (wrong
//                      unit, malformed number) -- the one status that means
//                      "something is actually wrong with this reading"
export type MetricOutcomeStatus = "updated" | "empty" | "not_configured" | "unknown_upstream" | "unavailable" | "invalid";

export type MetricOutcomeErrorKind = "unavailable" | "not_configured" | "unknown_upstream" | "invalid";

export function metricOutcomeStatus(errorKind: MetricOutcomeErrorKind | null, isEmptyValue: boolean): MetricOutcomeStatus {
  if (errorKind) return errorKind;
  return isEmptyValue ? "empty" : "updated";
}

// Whether each status counts as a refresh degradation. A `Record` over the
// full MetricOutcomeStatus union, not a predicate over the "good" statuses
// (e.g. `!== "updated"`): that shape lets a newly added status silently join
// the degrading set just by existing, which is exactly how a wrong
// classification landed here in the first place (§6.1). With a Record,
// adding a status to the union without adding it here is a compile error --
// there is no default to fall into.
export const DEGRADES_REFRESH: Record<MetricOutcomeStatus, boolean> = {
  updated: false,
  empty: true,
  not_configured: false,
  unknown_upstream: false,
  unavailable: true,
  invalid: true,
};

// Rank among the statuses that *do* degrade, used only to pick which single
// problem a refresh's degraded event reports.
const PROBLEM_RANK: Record<MetricOutcomeStatus, number> = {
  updated: -1,
  not_configured: -1,
  unknown_upstream: -1,
  empty: 0,
  invalid: 1,
  unavailable: 2,
};

export function isRefreshDegraded(outcomes: ReadonlyArray<{ status: MetricOutcomeStatus }>): boolean {
  return outcomes.some((outcome) => DEGRADES_REFRESH[outcome.status]);
}

/**
 * Picks which single problem a refresh's degraded event reports, by
 * PROBLEM_RANK (unavailable > invalid > empty) -- never by array position.
 * The outcomes array's order is an implementation detail of which entity
 * happens to be listed first in refresh-energy-data.ts; a reported error
 * code (or attributed source) that changes when that list is merely
 * reordered is the same "attribution by accident" defect as §9.1's grid/
 * xiaomi_home mix-up, just one level down. Ties at the same rank keep
 * whichever outcome was encountered first, so the result is a deterministic
 * function of the input array's *contents*, independent of order among
 * different-rank problems.
 */
export function selectReportedProblem<T extends { status: MetricOutcomeStatus }>(outcomes: readonly T[]): T | null {
  let best: T | null = null;
  for (const outcome of outcomes) {
    if (!DEGRADES_REFRESH[outcome.status]) continue;
    if (!best || PROBLEM_RANK[outcome.status] > PROBLEM_RANK[best.status]) best = outcome;
  }
  return best;
}

export function safeErrorCodeForStatus(status: MetricOutcomeStatus): "upstream_unavailable" | "invalid_measurement" | null {
  if (status === "unavailable") return "upstream_unavailable";
  if (status === "invalid") return "invalid_measurement";
  return null;
}

// The subset of MetricOutcomeStatus an observability event's `failure_kind`
// can carry (PLAN_UI_FIX_2 §12.3/§12.4) -- distinct from safeErrorCodeForStatus
// above, which deliberately collapses "empty" to null because it long
// predates the panel and only ever fed a 5-value safe_error_code shared with
// unrelated component failures (auth_invalid, storage_unavailable, ...).
// failure_kind exists specifically so the status panel can say *why* a
// metric didn't update, and "no rows came back" is exactly as reportable a
// reason as "unavailable" or "invalid" -- it must not be silently dropped.
export type ObservabilityFailureKind = "unknown_upstream" | "invalid" | "unavailable" | "empty";

export function failureKindForStatus(status: MetricOutcomeStatus): ObservabilityFailureKind | null {
  if (status === "updated" || status === "not_configured") return null;
  return status;
}

export type RefreshOutcomeSource = "state_grid" | "xiaomi_home";

// The metric key a *reportable* solar-daily-guard rejection is filed under
// once folded into the same ranking as the real per-entity metricOutcomes
// below. It is exclusively about the Xiaomi/solar candidate stream, never
// state_grid.
export const SOLAR_DAILY_GUARD_METRIC = "solar_daily_guard";

/**
 * Not every guard rejection is a fault. guardSolarDailyCandidates rejects for
 * two reasons and they mean opposite things about the health of a refresh:
 *
 * - `source_entity_mismatch` -- a candidate arrived stamped with an entity
 *   that is not the currently mapped solar_energy_today (or is on the
 *   permanent retirement denylist). Something upstream is feeding us rows
 *   from the wrong device. Worth reporting.
 * - `recorder_overwrite_guarded` -- a Recorder `change` statistic computed
 *   over a partial day came in below the value already persisted for that
 *   date from a direct Today-entity read, and the guard refused to let the
 *   smaller number overwrite the larger one. That is the guard succeeding.
 *   Nothing is wrong, nothing was lost, and there is nothing a household
 *   member could do about it.
 *
 * The distinction is not hypothetical. Measured during this release's
 * migration rehearsal against a real copy of the production databases: the
 * refresh came back degraded solely on `recorder_overwrite_guarded`, and it
 * does so on essentially every refresh -- candidates are stamped with
 * entityMap.entities.solar_energy_today and checked against that same id, so
 * `source_entity_mismatch` cannot fire at all in the current configuration.
 * Treating "any rejection" as a degradation therefore meant a permanent
 * "小米 · 数据刷新 失败" on the household's status panel: the identical false
 * alarm §6.1 exists to remove, merely re-attributed from 国网 to 小米.
 */
export type SolarGuardRejectionReason = "source_entity_mismatch" | "recorder_overwrite_guarded";

const REPORTABLE_GUARD_REJECTION: Record<SolarGuardRejectionReason, boolean> = {
  source_entity_mismatch: true,
  recorder_overwrite_guarded: false,
};

/**
 * Folds a reportable solar-daily-guard rejection into the same outcomes list
 * the real per-entity metricOutcomes use, so both isRefreshDegraded and
 * selectReportedProblem rank it exactly like any other metric outcome
 * (PLAN_UI_FIX_2 §6.2). Before this existed, refresh-energy-data.ts had two
 * independent, unconditional call sites into recordRefreshPartial() -- one
 * for a guard rejection, one for the metricOutcomes-derived `degraded` case
 * -- so a refresh where both were true wrote two refresh.partial events and
 * double-counted the "连续 N 次未成功" streak by 2 in one step. Merging the
 * guard rejection into the one list that selectReportedProblem already ranks
 * makes "at most one reported problem per refresh" a structural property of
 * the call site instead of something two separate conditionals had to agree
 * on by convention -- and it fixes the same disagreement for the refresh
 * timing outcome (recordObservedDurationSince), which previously read
 * `degraded` from metricOutcomes alone and so recorded a "success" duration
 * for a refresh that had, in fact, just written a degraded event for the
 * guard rejection.
 *
 * At most one guard outcome is appended however many candidates were
 * rejected: the fact being reported is "the solar candidates were
 * mis-sourced", not how many rows happened to arrive that cycle.
 */
export function mergeSolarGuardOutcome<T extends { source: RefreshOutcomeSource; metric: string; status: MetricOutcomeStatus }>(
  metricOutcomes: readonly T[],
  rejections: ReadonlyArray<{ reason: SolarGuardRejectionReason }>,
): Array<T | { source: "xiaomi_home"; metric: typeof SOLAR_DAILY_GUARD_METRIC; status: "invalid" }> {
  const reportable = rejections.some((rejection) => REPORTABLE_GUARD_REJECTION[rejection.reason]);
  if (!reportable) return [...metricOutcomes];
  return [...metricOutcomes, { source: "xiaomi_home" as const, metric: SOLAR_DAILY_GUARD_METRIC, status: "invalid" as const }];
}
