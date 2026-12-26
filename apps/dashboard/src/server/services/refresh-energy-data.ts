import "server-only";

import { randomUUID } from "node:crypto";
import { nowIso, shanghaiDateForInstant } from "@/domain/time";
import { storageUnit } from "@/domain/energy";
import {
  failureKindForStatus,
  isRefreshDegraded,
  mergeSolarGuardOutcome,
  metricOutcomeStatus,
  safeErrorCodeForStatus,
  selectReportedProblem,
  type MetricOutcomeErrorKind,
  type MetricOutcomeStatus,
} from "@/domain/refresh-outcome";
import { healthOutcomes, decidesSourceHealth, type SourceMetric } from "@/domain/source-health";
import { loadEntityMap } from "@/server/config/entity-map";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import { SourceRuntimeStatusRepository } from "@/server/db/repositories/source-runtime-status-repository";
import { SyncRunRepository } from "@/server/db/repositories/sync-run-repository";
import { getServerEnvironment, readHomeAssistantToken } from "@/server/env";
import { HomeAssistantClient, HomeAssistantEntityUnavailableError, HomeAssistantUnavailableError, HomeAssistantUnknownStateError } from "@/server/home-assistant/client";
import { HomeAssistantRecorderClient } from "@/server/home-assistant/recorder-statistics-client";
import {
  attachEstimatedGridDailyCharges,
  parseGridBalanceState,
  parseGridCurrentMonthState,
  parseGridDailyState,
  parseGridMonthlyState,
  parseGridTouDaily,
  parseGridYearlyChargeState,
  parseGridYearlyEnergyState,
} from "@/server/home-assistant/state-grid-adapter";
import { parseXiaomiDailyHistoryAttribute, parseXiaomiDailyStatistics, parseXiaomiEnergyState, parseXiaomiPowerState, parseXiaomiTemperatureState } from "@/server/home-assistant/xiaomi-energy-adapter";
import { persistSolarDailyCandidates } from "@/server/ingestion/solar-daily-ingestion";
import { getObservabilityRepository } from "@/server/observability";
import { recordObservedDurationSince } from "@/server/observability/timing";

// The outcome taxonomy itself (MetricOutcomeStatus, which statuses degrade,
// how the reported problem is picked) lives in domain/refresh-outcome.ts as
// pure, HA-independent logic (PLAN_UI_FIX_2 §6.2, §9.1) so it is directly
// unit-testable without a live Home Assistant connection.
export type RefreshResult = {
  syncRunId: string;
  recordsWritten: number;
  sourceStatuses: Array<{ source: "state_grid" | "xiaomi_home"; status: "available" | "stale" | "unavailable" | "unknown" | "delayed" | "auth_required" | "failed"; observedAt: string; lastSuccessAt: string | null; safeErrorCode: string | null }>;
  metricOutcomes: Array<{ source: "state_grid" | "xiaomi_home"; metric: SourceMetric; status: MetricOutcomeStatus }>;
};

let inFlightRefresh: Promise<RefreshResult> | null = null;

/** Rejected by stateRequest() below for an optional entity that simply isn't in the entity map -- not an upstream fact, never HA's to report. */
class OptionalEntityNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OptionalEntityNotConfiguredError";
  }
}

// Records this refresh cycle's outcome for one source (state_grid or
// xiaomi_home) -- unconditionally, success included, not only on failure
// (PLAN_UI_FIX_2 §12.8). observability-repository.ts's REFRESH_SOURCE_STATE_
// QUERY reads the single latest "refresh"-component event per source as that
// source's *current* state; when an event was only ever written on failure
// (the pre-§12.8 shape), a source that failed once could never report
// recovered again, because there was no later event that could move "latest
// per source" back. MEASURED against the real server, not reasoned about: a
// real source failed once, a later real refresh genuinely succeeded for it,
// and the summary kept reporting the old failure indefinitely. Writing one
// row per source on every refresh -- success included -- makes "the latest
// event per source" actually mean the source's current state.
//
// `problem` is that source's own top-ranked entry from selectReportedProblem,
// scoped to only that source's metricOutcomes (never the global top problem
// across both sources) -- so state_grid and xiaomi_home are attributed
// independently and neither source's problem can hide behind the other's,
// the same independence the refresh_sources contract doc comment already
// promises. `null` means every one of that source's own metrics came back
// non-degrading this cycle: a real success, not merely "nothing worse
// happened to report".
//
// `metric` and `failureKind` carry the structured "why" the status panel
// renders on failure (PLAN_UI_FIX_2 §12.3/§12.4): our own metric vocabulary
// and the metricOutcomeStatus that produced it, never an entity id, household
// value, or raw exception message -- these routes have no authentication.
function recordRefreshSourceOutcome(occurredAt: string, source: "state_grid" | "xiaomi_home", problem: { metric: SourceMetric; status: MetricOutcomeStatus } | null): void {
  try {
    getObservabilityRepository().recordEvent({
      occurred_at: occurredAt,
      component: "refresh",
      event: "refresh.outcome",
      outcome: problem ? "degraded" : "success",
      safe_error_code: problem ? safeErrorCodeForStatus(problem.status) : null,
      source,
      metric: problem ? problem.metric : null,
      failure_kind: problem ? failureKindForStatus(problem.status) : null,
    });
  } catch {
    // The diagnostics store is intentionally independent from energy writes.
  }
}

export function refreshEnergyData(): Promise<RefreshResult> {
  if (!inFlightRefresh) {
    inFlightRefresh = executeRefresh().finally(() => { inFlightRefresh = null; });
  }
  return inFlightRefresh;
}

async function executeRefresh(): Promise<RefreshResult> {
  const startedAt = Date.now();
  const environment = getServerEnvironment();
  const entityMap = loadEntityMap(environment.DASHBOARD_ENTITY_MAP_PATH);
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
  const syncRuns = new SyncRunRepository(database);
  const repository = new EnergyRepository(database);
  const sourceStatuses = new SourceRuntimeStatusRepository(database);
  const syncRunId = randomUUID();
  const collectedAt = nowIso();
  syncRuns.start(syncRunId, collectedAt);
  try {
    const client = new HomeAssistantClient(
      environment.HA_BASE_URL ?? "",
      readHomeAssistantToken(environment),
      environment.HA_TIMEOUT_MS,
    );
    const recorderClient = new HomeAssistantRecorderClient(
      environment.HA_BASE_URL ?? "",
      readHomeAssistantToken(environment),
      environment.HA_TIMEOUT_MS,
    );
    // Every source/metric is independently settled before SQLite work begins.
    // A state-grid polling delay or an unavailable current-month value must not
    // discard a valid Xiaomi measurement or a previously persisted grid value.
    const stateRequest = (entityId: string | undefined) => entityId
      ? client.getState(entityId)
      : Promise.reject(new OptionalEntityNotConfiguredError("Optional Home Assistant entity is not configured"));
    const settled = await Promise.all([
      stateRequest(entityMap.entities.grid_daily),
      stateRequest(entityMap.entities.grid_month_usage),
      stateRequest(entityMap.entities.grid_current_month),
      stateRequest(entityMap.entities.solar_energy_today),
      stateRequest(entityMap.entities.solar_energy_month),
      stateRequest(entityMap.entities.solar_power_now),
      stateRequest(entityMap.entities.solar_power_watchdog),
      stateRequest(entityMap.entities.grid_balance),
      stateRequest(entityMap.entities.grid_energy_year),
      stateRequest(entityMap.entities.grid_charge_year),
      stateRequest(entityMap.entities.inverter_temperature),
      stateRequest(entityMap.entities.solar_daily_history),
    ].map(async (request) => {
      try { return { ok: true as const, value: await request }; }
      catch (error) { return { ok: false as const, error }; }
    }));
    const [
      gridDailyResult, gridMonthlyResult, gridCurrentResult, solarTodayResult, solarMonthResult, solarPowerResult, solarWatchdogResult,
      gridBalanceResult, gridEnergyYearResult, gridChargeYearResult, inverterTemperatureResult, solarDailyHistoryResult,
    ] = settled;
    const solarStatisticsResult = await (async () => {
      try {
        return { ok: true as const, value: await recorderClient.getDailyEnergyChanges(entityMap.entities.solar_energy_today, new Date(Date.now() - 35 * 86_400_000)) };
      } catch (error) {
        return { ok: false as const, error };
      }
    })();

    const parse = <T>(result: typeof gridDailyResult, parser: (value: unknown) => T): { value: T | null; error: unknown | null } => {
      if (!result.ok) return { value: null, error: result.error };
      try { return { value: parser(result.value), error: null }; }
      catch (error) { return { value: null, error }; }
    };
    const gridDailyParsed = parse(gridDailyResult, parseGridDailyState);
    const gridTouParsed = parse(gridDailyResult, parseGridTouDaily);
    const gridMonthlyParsed = parse(gridMonthlyResult, parseGridMonthlyState);
    const gridCurrentParsed = parse(gridCurrentResult, parseGridCurrentMonthState);
    const solarTodayParsed = parse(solarTodayResult, parseXiaomiEnergyState);
    const solarMonthParsed = parse(solarMonthResult, parseXiaomiEnergyState);
    const solarStatisticsParsed = parse(solarStatisticsResult, (value) => parseXiaomiDailyStatistics(value, entityMap.entities.solar_energy_today));
    const solarPowerParsed = parse(solarPowerResult, parseXiaomiPowerState);
    const solarWatchdogParsed = parse(solarWatchdogResult, parseXiaomiPowerState);
    // The following four entities are optional in the entity map. Their
    // absence must never degrade the state_grid/xiaomi_home overall status;
    // they are tracked as independent metric outcomes only.
    const gridBalanceParsed = parse(gridBalanceResult, parseGridBalanceState);
    const gridEnergyYearParsed = parse(gridEnergyYearResult, parseGridYearlyEnergyState);
    const gridChargeYearParsed = parse(gridChargeYearResult, parseGridYearlyChargeState);
    const inverterTemperatureParsed = parse(inverterTemperatureResult, parseXiaomiTemperatureState);
    const solarDailyHistoryParsed = parse(solarDailyHistoryResult, parseXiaomiDailyHistoryAttribute);
    const gridMonthly = gridMonthlyParsed.value ?? [];
    const gridDaily = attachEstimatedGridDailyCharges(gridDailyParsed.value ?? [], gridMonthly);
    const gridTou = gridTouParsed.value ?? [];
    const gridBalance = gridBalanceParsed.value;
    const gridEnergyYear = gridEnergyYearParsed.value;
    const gridChargeYear = gridChargeYearParsed.value;
    const inverterTemperature = inverterTemperatureParsed.value;
    const gridCurrent = gridCurrentParsed.value;
    const solarPower = solarPowerParsed.value;
    const solarToday = solarTodayParsed.value;
    const solarMonth = solarMonthParsed.value;
    // Three sources, layered weakest coverage last so the existing numbers do
    // not move: the plug's own cloud history reaches back about seven months
    // but is only refreshed every ~600s upstream, Recorder covers the weeks
    // since the Today entity was created, and the live Today read is the only
    // one that is current for today. Later writes win, so this only ever adds
    // days nobody had before.
    const solarDailyByDate = new Map((solarDailyHistoryParsed.value ?? []).map((row) => [row.date, row]));
    for (const row of solarStatisticsParsed.value ?? []) solarDailyByDate.set(row.date, row);
    if (solarToday) {
      const today = shanghaiDateForInstant(new Date(collectedAt));
      solarDailyByDate.set(today, {
        date: today,
        valueWh: solarToday.valueWh,
        sourceEntityId: solarToday.sourceEntityId,
        sourceUpdatedAt: solarToday.sourceUpdatedAt,
      });
    }
    const solarDaily = [...solarDailyByDate.values()].sort((left, right) => left.date.localeCompare(right.date));

    repository.upsertDailyWithTou(
      gridDaily.map((row) => ({ source: "state_grid" as const, subjectId: entityMap.subject_id, metric: "grid_energy_daily" as const, sourceEntityId: row.sourceEntityId, date: row.date, valueWh: row.valueWh, chargeCents: row.chargeCents, chargeQuality: row.chargeQuality, sourceUpdatedAt: row.sourceUpdatedAt, collectedAt, quality: "ok" as const })),
      gridTou.map((row) => ({ source: "state_grid" as const, subjectId: entityMap.subject_id, date: row.date, valleyWh: row.valleyWh, flatWh: row.flatWh, peakWh: row.peakWh, tipWh: row.tipWh, consistencyStatus: row.consistencyStatus, sourceEntityId: row.sourceEntityId, sourceUpdatedAt: row.sourceUpdatedAt, collectedAt, quality: "ok" as const })),
    );
    // Solar dailies go through the ingestion guard, never a raw upsertDaily:
    // every candidate must come from the currently mapped solar_energy_today
    // entity, and a Recorder `change` observed over a partial-day gap must never
    // overwrite an already-persisted larger same-date value (see
    // domain/solar-daily-guard.ts). Writing them directly here would silently
    // reintroduce both defects that guard exists to prevent.
    const solarGuardResult = persistSolarDailyCandidates(repository, entityMap.subject_id, [entityMap.entities.solar_energy_today, entityMap.entities.solar_daily_history], solarDaily, collectedAt);
    if (gridBalance) {
      repository.upsertGridBalance({ source: "state_grid", subjectId: entityMap.subject_id, balanceCents: gridBalance.balanceCents, historyOweCents: gridBalance.historyOweCents, penaltyCents: gridBalance.penaltyCents, balanceDate: gridBalance.balanceDate, accountType: gridBalance.accountType, sourceEntityId: gridBalance.sourceEntityId, sourceUpdatedAt: gridBalance.sourceUpdatedAt, collectedAt, quality: "ok" });
    }
    // The Miot `Energy Month` value is snapshotted into a real monthly row
    // every refresh so it accumulates its own multi-month history, starting
    // from whichever Shanghai month collection first observes it.
    const solarMonthlySnapshot = solarMonth ? {
      source: "xiaomi_home" as const,
      subjectId: entityMap.subject_id,
      metric: "solar_energy_monthly" as const,
      sourceEntityId: solarMonth.sourceEntityId,
      month: shanghaiDateForInstant(new Date(collectedAt)).slice(0, 7),
      valueInteger: solarMonth.valueWh,
      unit: storageUnit.wh,
      sourceUpdatedAt: solarMonth.sourceUpdatedAt,
      collectedAt,
      quality: "ok" as const,
    } : null;
    repository.upsertMonthly([
      ...gridMonthly.flatMap((row) => [
        { source: "state_grid" as const, subjectId: entityMap.subject_id, metric: "grid_energy_monthly" as const, sourceEntityId: row.sourceEntityId, month: row.month, valueInteger: row.usageWh, unit: storageUnit.wh, sourceUpdatedAt: row.sourceUpdatedAt, collectedAt, quality: "ok" as const },
        { source: "state_grid" as const, subjectId: entityMap.subject_id, metric: "grid_charge_monthly" as const, sourceEntityId: row.sourceEntityId, month: row.month, valueInteger: row.chargeCents, unit: storageUnit.cents, sourceUpdatedAt: row.sourceUpdatedAt, collectedAt, quality: "ok" as const },
      ]),
      ...(solarMonthlySnapshot ? [solarMonthlySnapshot] : []),
    ]);
    // Same rule as realtime ingestion: a month total HA reports as unavailable or
    // invalid has no current value, so the retained row must go. A transport
    // outage (HA unreachable) says nothing about the entity and keeps it.
    if (solarMonthParsed.error && !(solarMonthParsed.error instanceof HomeAssistantUnavailableError)) {
      repository.deleteLatest("xiaomi_home", entityMap.subject_id, "solar_energy_month");
    }
    repository.upsertLatest([
      ...(gridCurrent ? [{ source: "state_grid" as const, subjectId: entityMap.subject_id, metric: "grid_energy_month_current" as const, sourceEntityId: gridCurrent.sourceEntityId, valueInteger: gridCurrent.valueWh, unit: storageUnit.wh, sourceUpdatedAt: gridCurrent.sourceUpdatedAt, collectedAt, quality: "ok" as const }] : []),
      ...(solarToday ? [{ source: "xiaomi_home" as const, subjectId: entityMap.subject_id, metric: "solar_energy_today" as const, sourceEntityId: solarToday.sourceEntityId, valueInteger: solarToday.valueWh, unit: storageUnit.wh, sourceUpdatedAt: solarToday.sourceUpdatedAt, collectedAt, quality: "ok" as const }] : []),
      ...(solarMonth ? [{ source: "xiaomi_home" as const, subjectId: entityMap.subject_id, metric: "solar_energy_month" as const, sourceEntityId: solarMonth.sourceEntityId, valueInteger: solarMonth.valueWh, unit: storageUnit.wh, sourceUpdatedAt: solarMonth.sourceUpdatedAt, collectedAt, quality: "ok" as const }] : []),
      ...(solarPower ? [{ source: "xiaomi_home" as const, subjectId: entityMap.subject_id, metric: "solar_power_now" as const, sourceEntityId: solarPower.sourceEntityId, valueInteger: solarPower.valueW, unit: storageUnit.watts, sourceUpdatedAt: solarPower.sourceUpdatedAt, collectedAt, quality: "ok" as const }] : []),
      ...(gridEnergyYear ? [{ source: "state_grid" as const, subjectId: entityMap.subject_id, metric: "grid_energy_year_current" as const, sourceEntityId: gridEnergyYear.sourceEntityId, valueInteger: gridEnergyYear.valueWh, unit: storageUnit.wh, sourceUpdatedAt: gridEnergyYear.sourceUpdatedAt, collectedAt, quality: "ok" as const }] : []),
      ...(gridChargeYear ? [{ source: "state_grid" as const, subjectId: entityMap.subject_id, metric: "grid_charge_year_current" as const, sourceEntityId: gridChargeYear.sourceEntityId, valueInteger: gridChargeYear.valueCents, unit: storageUnit.cents, sourceUpdatedAt: gridChargeYear.sourceUpdatedAt, collectedAt, quality: "ok" as const }] : []),
      ...(inverterTemperature ? [{ source: "xiaomi_home" as const, subjectId: entityMap.subject_id, metric: "inverter_temperature" as const, sourceEntityId: inverterTemperature.sourceEntityId, valueInteger: inverterTemperature.valueCTenths, unit: storageUnit.celsiusTenths, sourceUpdatedAt: inverterTemperature.sourceUpdatedAt, collectedAt, quality: "ok" as const }] : []),
    ]);
    if (solarPower || solarToday || solarMonth) {
      const smallInverterMissing = Boolean(
        solarPower?.smallInverterMissing ||
        solarToday?.smallInverterMissing ||
        solarMonth?.smallInverterMissing,
      );
      repository.upsertSolarInverterCoverage(entityMap.subject_id, smallInverterMissing, collectedAt);
    }
    // Every reading this refresh looked at, tagged with its source and the
    // metric name that domain/source-health.ts classifies. The per-source status
    // below and the outcomes further down are both derived from this one list.
    const outcomeInputs: Array<{ source: "state_grid" | "xiaomi_home"; metric: SourceMetric; parsed: { value: unknown; error: unknown | null } }> = [
      { source: "state_grid", metric: "grid_energy_daily", parsed: gridDailyParsed },
      { source: "state_grid", metric: "grid_energy_monthly", parsed: gridMonthlyParsed },
      { source: "state_grid", metric: "grid_energy_month_current", parsed: gridCurrentParsed },
      { source: "xiaomi_home", metric: "solar_power_now", parsed: solarPowerParsed },
      { source: "xiaomi_home", metric: "solar_energy_today", parsed: solarTodayParsed },
      { source: "xiaomi_home", metric: "solar_energy_month", parsed: solarMonthParsed },
      { source: "xiaomi_home", metric: "solar_energy_daily", parsed: solarStatisticsParsed },
      // Tracked as its own metric; source-health.ts classifies it a reference
      // metric (an optional entity map key), so it never decides xiaomiStatus.
      { source: "xiaomi_home", metric: "solar_energy_daily_history", parsed: solarDailyHistoryParsed },
      { source: "xiaomi_home", metric: "solar_power_watchdog", parsed: solarWatchdogParsed },
      { source: "state_grid", metric: "grid_tou_daily", parsed: gridTouParsed },
      { source: "state_grid", metric: "grid_balance", parsed: gridBalanceParsed },
      { source: "state_grid", metric: "grid_energy_year_current", parsed: gridEnergyYearParsed },
      { source: "state_grid", metric: "grid_charge_year_current", parsed: gridChargeYearParsed },
      { source: "xiaomi_home", metric: "inverter_temperature", parsed: inverterTemperatureParsed },
      { source: "xiaomi_home", metric: "solar_energy_monthly", parsed: solarMonthParsed },
    ];
    const safeStatus = (errors: unknown[], hasValue: boolean, hasDelayedData = false) => {
      if (hasValue) return { status: "available" as const, safeErrorCode: null };
      const unavailable = errors.some((error) => error instanceof HomeAssistantUnavailableError || error instanceof HomeAssistantEntityUnavailableError);
      // An explicitly unavailable HA entity is a transport/source outage, even
      // when the history arrays are empty.  The old `hasDelayedData` shortcut
      // masked exactly this case as an ordinary reporting delay.
      if (unavailable) return { status: "unavailable" as const, safeErrorCode: "upstream_unavailable" };
      if (errors.length === 0 || hasDelayedData) return { status: "delayed" as const, safeErrorCode: null };
      return { status: "unknown" as const, safeErrorCode: "invalid_measurement" };
    };
    const gridStatus = safeStatus([gridDailyParsed.error, gridMonthlyParsed.error, gridCurrentParsed.error].filter(Boolean), gridDaily.length > 0 || gridMonthly.length > 0 || Boolean(gridCurrent), gridDaily.length === 0 && gridMonthly.length === 0);
    // Only health metrics (domain/source-health.ts) speak for the source: a
    // reference metric such as the month total neither adds an error nor counts
    // as the "has a value" that keeps the source available.
    const xiaomiStatus = safeStatus(
      outcomeInputs.filter((input) => input.source === "xiaomi_home" && decidesSourceHealth(input.metric)).map((input) => input.parsed.error).filter(Boolean),
      solarDaily.length > 0 || Boolean(solarPower) || Boolean(solarWatchdogParsed.value),
    );
    const runtimeStates = [
      { source: "state_grid" as const, status: gridStatus.status, observedAt: collectedAt, lastSuccessAt: gridStatus.status === "available" ? collectedAt : null, safeErrorCode: gridStatus.safeErrorCode },
      { source: "xiaomi_home" as const, status: xiaomiStatus.status, observedAt: collectedAt, lastSuccessAt: xiaomiStatus.status === "available" ? collectedAt : null, safeErrorCode: xiaomiStatus.safeErrorCode },
    ];
    // Dispatches on the error's *type*, never on its message text (PLAN_UI_
    // FIX_2 §6.2) -- a taxonomy that depends on exception wording is not a
    // taxonomy. HomeAssistantUnknownStateError and OptionalEntityNotConfiguredError
    // are both thrown well before any generic parse/unit Error would be, so a
    // real invalid reading (wrong unit, malformed number) still falls through
    // to the final `invalid` branch unchanged. The instanceof dispatch is the
    // one HA-specific part; metricOutcomeStatus() itself (domain/refresh-
    // outcome.ts) is pure and knows nothing about these error classes.
    const errorKindFor = (error: unknown): MetricOutcomeErrorKind | null => {
      if (!error) return null;
      if (error instanceof HomeAssistantUnavailableError) return "unavailable";
      if (error instanceof HomeAssistantEntityUnavailableError) return "unavailable";
      if (error instanceof OptionalEntityNotConfiguredError) return "not_configured";
      if (error instanceof HomeAssistantUnknownStateError) return "unknown_upstream";
      return "invalid";
    };
    const outcomeFor = (source: "state_grid" | "xiaomi_home", metric: SourceMetric, parsed: { value: unknown; error: unknown | null }): { source: "state_grid" | "xiaomi_home"; metric: SourceMetric; status: MetricOutcomeStatus } => ({
      source,
      metric,
      status: metricOutcomeStatus(errorKindFor(parsed.error), Array.isArray(parsed.value) && parsed.value.length === 0),
    });
    // mergeSolarGuardOutcome folds a *reportable* solar-daily guard rejection
    // in as one more outcome, ranked by the same PROBLEM_RANK as any other
    // metric (PLAN_UI_FIX_2 §6.2) -- see its doc comment in domain/refresh-
    // outcome.ts. Before this, a guard rejection was reported through a
    // second, independent, unconditional call site, so a refresh where both
    // the guard rejected a candidate *and* a metric outcome degraded wrote
    // two refresh.partial events and double-counted the "连续 N 次" streak.
    // Folding it into this one list makes "at most one reported problem per
    // refresh" structural rather than something two call sites had to agree
    // on.
    //
    // The whole rejection list is passed, not its length: a
    // recorder_overwrite_guarded rejection is the guard doing its job and
    // must not degrade the refresh, while a source_entity_mismatch must.
    // Since candidates are stamped with the same solar_energy_today id the
    // guard checks them against (above), only the routine kind can actually
    // occur today -- and counting it as a fault put a permanent failure on
    // the household's status panel.
    const metricOutcomes = mergeSolarGuardOutcome(
      outcomeInputs.map((input) => outcomeFor(input.source, input.metric, input.parsed)),
      solarGuardResult.rejected,
    );
    // One derived predicate, used both for the degraded event below and for
    // the refresh timing outcome further down; two separately written copies
    // of the same condition could disagree about whether a run was degraded.
    // isRefreshDegraded() (domain/refresh-outcome.ts) is the one definition
    // of which statuses count.
    // Only health metrics count: a reference metric's outcome is still in
    // metricOutcomes (and in the result) but never degrades its source.
    const healthMetricOutcomes = healthOutcomes(metricOutcomes);
    const degraded = isRefreshDegraded(healthMetricOutcomes);
    // One row per source, every refresh -- see recordRefreshSourceOutcome
    // above (PLAN_UI_FIX_2 §12.8). Each source's reported problem is chosen
    // by severity rank (unavailable > invalid > empty), not by array
    // position, from only that source's own metricOutcomes entries -- the
    // same attribution-by-accident hazard as §9.1 one level down, now closed
    // per source rather than once globally: a real state_grid problem must
    // never be masked by a worse xiaomi_home problem winning the single old
    // global selectReportedProblem() call, or vice versa.
    for (const source of ["state_grid", "xiaomi_home"] as const) {
      const problem = selectReportedProblem(healthMetricOutcomes.filter((outcome) => outcome.source === source));
      recordRefreshSourceOutcome(collectedAt, source, problem);
    }
    for (const state of runtimeStates) sourceStatuses.upsert(state);
    // Solar dailies count what the guard actually accepted, not how many
    // candidates were offered: recordsWritten must reflect real writes, and a
    // rejected candidate is deliberately not written.
    const recordsWritten = gridDaily.length + gridTou.length + solarGuardResult.accepted.length + gridMonthly.length * 2 + Number(Boolean(solarMonthlySnapshot))
      + Number(Boolean(gridCurrent)) + Number(Boolean(solarToday)) + Number(Boolean(solarMonth)) + Number(Boolean(solarPower))
      + Number(Boolean(gridBalance)) + Number(Boolean(gridEnergyYear)) + Number(Boolean(gridChargeYear)) + Number(Boolean(inverterTemperature));
    if (recordsWritten === 0) {
      throw new HomeAssistantUnavailableError("No configured energy metric was available from Home Assistant");
    }
    syncRuns.finish(syncRunId, "succeeded", recordsWritten);
    recordObservedDurationSince("refresh", degraded ? "degraded" : "success", startedAt);
    return { syncRunId, recordsWritten, sourceStatuses: runtimeStates, metricOutcomes };
  } catch (error) {
    recordObservedDurationSince("refresh", "failure", startedAt);
    syncRuns.finish(syncRunId, "failed", 0, error instanceof Error && error.name === "HomeAssistantUnavailableError" ? "upstream_unavailable" : "refresh_failed");
    throw error;
  } finally {
    database.close();
  }
}
