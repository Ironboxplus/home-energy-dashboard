import "server-only";

import { createHash } from "node:crypto";
import {
  dashboardSnapshotSchema,
  type DashboardSnapshot,
} from "@/contracts/dashboard";
import type { SolarForecastCard } from "@/contracts/solar-forecast";
import { buildFullHistoryShanghaiCalendarWindow } from "@/domain/calendar";
import type { DaylightDay } from "@/domain/daylight";
import { balanceSeverity } from "@/domain/grid-balance";
import { aggregateTou } from "@/domain/grid-tou";
import { freshnessFor, type PersistedQuality } from "@/domain/freshness";
import { downsamplePowerSamples } from "@/domain/power-window";
import { isRetiredSolarDailySourceEntity } from "@/domain/solar-daily-guard";
import { healthReadings } from "@/domain/source-health";
import { addShanghaiDays, shanghaiDateForInstant } from "@/domain/time";
import {
  centsToCnyString,
  tenthsCToCelsiusString,
  whToKwhString,
} from "@/domain/units";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import type { MeasurementSample } from "@/server/db/repositories/measurement-sample-repository";

export type SourceFreshnessTtls = {
  gridTtlMs: number;
  xiaomiTtlMs: number;
};

function normalizeInstant(value: string): string {
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime()))
    throw new Error("Persisted timestamp is not a valid instant");
  return instant.toISOString();
}

function latestSourceState(
  items: Array<{
    sourceUpdatedAt: string;
    collectedAt: string;
    quality: PersistedQuality;
  }>,
  ttlMs: number,
  now: Date,
): DashboardSnapshot["freshness"]["state_grid"] {
  const latestObservation = [...items].sort(
    (left, right) =>
      new Date(right.collectedAt).getTime() -
        new Date(left.collectedAt).getTime() ||
      new Date(right.sourceUpdatedAt).getTime() -
        new Date(left.sourceUpdatedAt).getTime(),
  )[0];
  const latestSourceUpdate = [...items].sort(
    (left, right) =>
      new Date(right.sourceUpdatedAt).getTime() -
      new Date(left.sourceUpdatedAt).getTime(),
  )[0];
  const latestCollectionQuality = latestObservation
    ? items
        .filter((item) => item.collectedAt === latestObservation.collectedAt)
        .some((item) => item.quality === "ok")
      ? "ok"
      : latestObservation.quality
    : null;
  return {
    // Home Assistant's last_updated is a value-change timestamp. An unchanged
    // cumulative sensor may legitimately keep it for hours. TTL freshness must
    // use the authenticated collection receipt instead.
    status:
      latestObservation && latestCollectionQuality
        ? freshnessFor(
            latestObservation.collectedAt,
            latestCollectionQuality,
            ttlMs,
            now,
          )
        : "missing",
    source_updated_at: latestSourceUpdate
      ? normalizeInstant(latestSourceUpdate.sourceUpdatedAt)
      : null,
    collected_at: latestObservation
      ? normalizeInstant(latestObservation.collectedAt)
      : null,
    persisted_quality: latestCollectionQuality,
  };
}

// History can refresh while a live sensor is unavailable. Every displayed
// live metric must have a valid recent receipt before the source is healthy.
function liveSourceState(
  items: Array<{
    sourceUpdatedAt: string;
    collectedAt: string;
    quality: PersistedQuality;
  } | null>,
  ttlMs: number,
  now: Date,
): DashboardSnapshot["freshness"]["xiaomi_home"] {
  const present = items.filter((item) => item !== null);
  if (!present.length) return latestSourceState([], ttlMs, now);
  const oldest = [...present].sort(
    (a, b) => Date.parse(a.collectedAt) - Date.parse(b.collectedAt),
  )[0]!;
  const complete = present.length === items.length;
  const allFresh =
    complete &&
    present.every(
      (item) =>
        freshnessFor(item.collectedAt, item.quality, ttlMs, now) === "ok",
    );
  return {
    status: allFresh ? "ok" : "stale",
    source_updated_at: normalizeInstant(oldest.sourceUpdatedAt),
    collected_at: normalizeInstant(oldest.collectedAt),
    persisted_quality: complete
      ? (present.find((item) => item.quality !== "ok")?.quality ?? "ok")
      : "missing",
  };
}

export function buildDashboardSnapshot(
  repository: EnergyRepository,
  subjectId: string,
  generatedAt: Date,
  freshnessTtls: SourceFreshnessTtls,
  realtimeSamples: MeasurementSample[] = [],
  solarForecastCard: SolarForecastCard | null = null,
  daylightDaily: DaylightDay[] = [],
): DashboardSnapshot {
  // Widened from the earlier 30-day slice: the dashboard's own SQLite is the
  // only long-term store for daily history (HA's own daily_history attribute
  // is only a current-calendar-month window), so returning everything the
  // database already has is both safe and the whole point of work package A.
  const gridDaily = repository.listDaily(
    "state_grid",
    subjectId,
    "grid_energy_daily",
    366,
  );
  // The repository read is mechanical and returns every row, including ones a
  // past migration retired as rollback evidence (see solar-daily-guard.ts). The
  // "which source entity is authoritative for solar_energy_daily" decision lives
  // once in the domain layer and is shared with the ingestion guard, so a
  // retired row can never resurface here as a fabricated observed reading.
  // Dropping the 30-day slice above widens the window past the retired rows'
  // dates, so this filter matters more now, not less.
  const solarDaily = repository
    .listDaily("xiaomi_home", subjectId, "solar_energy_daily", 366)
    .filter((row) => !isRetiredSolarDailySourceEntity(row.sourceEntityId));
  // energy_monthly is no longer a single-source table: it holds state_grid
  // rows AND the xiaomi_home solar_energy_monthly snapshot written on every
  // refresh cycle. Every consumer must therefore scope by source explicitly.
  // Reading it unfiltered used to be correct by coincidence, and the one place
  // that kept doing so let an always-fresh Xiaomi row report hours-stale grid
  // collection as "ok" — which also suppressed the route's background retry,
  // since that only fires when a freshness status is not "ok".
  const monthly = repository.listMonthlyAllSources(subjectId, 60);
  const gridMonthly = monthly.filter((row) => row.source === "state_grid");
  const gridCurrent = repository.getLatest(
    "state_grid",
    subjectId,
    "grid_energy_month_current",
  );
  const cachedSolarToday = repository.getLatest(
    "xiaomi_home",
    subjectId,
    "solar_energy_today",
  );
  const cachedSolarMonth = repository.getLatest(
    "xiaomi_home",
    subjectId,
    "solar_energy_month",
  );
  const solarPower = repository.getLatest(
    "xiaomi_home",
    subjectId,
    "solar_power_now",
  );
  const gridEnergyYear = repository.getLatest(
    "state_grid",
    subjectId,
    "grid_energy_year_current",
  );
  const gridChargeYear = repository.getLatest(
    "state_grid",
    subjectId,
    "grid_charge_year_current",
  );
  const inverterTemperature = repository.getLatest(
    "xiaomi_home",
    subjectId,
    "inverter_temperature",
  );
  const gridBalance = repository.getGridBalance(subjectId);
  const gridTouDaily = repository.listGridTouDaily(subjectId, 366);
  const today = shanghaiDateForInstant(generatedAt);
  const solarToday =
    cachedSolarToday &&
    shanghaiDateForInstant(new Date(cachedSolarToday.collectedAt)) === today
      ? cachedSolarToday
      : null;
  // A cumulative from an earlier month is not this month's total. Ingestion
  // drops the row when HA reports the month unavailable; this guards the
  // remaining case of a row that simply was never refreshed into the new month.
  const solarMonth =
    cachedSolarMonth &&
    shanghaiDateForInstant(new Date(cachedSolarMonth.collectedAt)).slice(0, 7) ===
      today.slice(0, 7)
      ? cachedSolarMonth
      : null;
  // PLAN_UI_FIX_5 §2.4 (corrected during acceptance): the fixed 24h power
  // window's own two boundary dates are always yesterday and today (a 24h
  // shift is exactly one calendar day under a fixed +08:00 offset), but that
  // alone only closes *one* night -- yesterday's sunset to today's sunrise.
  // A window whose end ("now") falls after today's own sunset needs
  // tomorrow's sunrise to close that second, still-in-progress night, which
  // is why tomorrow is included too (its forecast row is already fetched --
  // buildSolarForecastAssemblyInput reads out to today+20).
  const yesterday = addShanghaiDays(today, -1);
  const tomorrow = addShanghaiDays(today, 1);
  const daylightByDate = new Map(daylightDaily.map((day) => [day.date, day]));
  const daylight = [yesterday, today, tomorrow]
    .map((date) => daylightByDate.get(date))
    .filter((day): day is DaylightDay => day !== undefined);
  const solarCompleteThrough =
    [...solarDaily].reverse().find((row) => row.date < today)?.date ?? null;
  const monthlyByMonth = new Map<
    string,
    { kwh?: string; chargeCny?: string; sourceUpdatedAt: string }
  >();
  for (const row of gridMonthly) {
    const prior = monthlyByMonth.get(row.month);
    monthlyByMonth.set(row.month, {
      kwh:
        row.metric === "grid_energy_monthly"
          ? whToKwhString(row.valueInteger)
          : prior?.kwh,
      chargeCny:
        row.metric === "grid_charge_monthly"
          ? centsToCnyString(row.valueInteger)
          : prior?.chargeCny,
      sourceUpdatedAt:
        [prior?.sourceUpdatedAt, row.sourceUpdatedAt]
          .filter(Boolean)
          .sort()
          .at(-1) ?? row.sourceUpdatedAt,
    });
  }
  const latestCharge =
    gridMonthly.filter((row) => row.metric === "grid_charge_monthly").at(-1) ??
    null;
  const solarMonthly = monthly
    .filter(
      (row) =>
        row.source === "xiaomi_home" && row.metric === "solar_energy_monthly",
    )
    .sort((left, right) => left.month.localeCompare(right.month))
    .map((row) => ({
      month: row.month,
      kwh: whToKwhString(row.valueInteger),
      source_updated_at: row.sourceUpdatedAt,
    }));

  // TOU aggregate covers whichever calendar month is most recently
  // represented in grid_tou_daily; there is no fabricated split before any
  // real valley/flat/peak/tip data has been collected.
  const latestTouMonth =
    [...gridTouDaily]
      .map((row) => row.date.slice(0, 7))
      .sort()
      .at(-1) ?? null;
  const touRowsForLatestMonth = latestTouMonth
    ? gridTouDaily.filter((row) => row.date.startsWith(latestTouMonth))
    : [];
  const touAggregate = aggregateTou(
    touRowsForLatestMonth.map((row) => ({
      valleyWh: row.valleyWh,
      flatWh: row.flatWh,
      peakWh: row.peakWh,
      tipWh: row.tipWh,
    })),
  );
  const touPresent = touRowsForLatestMonth.length > 0;
  const payload = {
    schema_version: "1.0" as const,
    generated_at: generatedAt.toISOString(),
    summary: {
      grid_yesterday_kwh: gridDaily.at(-1)
        ? whToKwhString(gridDaily.at(-1)!.valueWh)
        : null,
      grid_month_kwh: gridCurrent
        ? whToKwhString(gridCurrent.valueInteger)
        : null,
      grid_latest_settled_month_charge_cny: latestCharge
        ? centsToCnyString(latestCharge.valueInteger)
        : null,
      solar_energy_today_kwh: solarToday
        ? whToKwhString(solarToday.valueInteger)
        : null,
      solar_energy_month_kwh: solarMonth
        ? whToKwhString(solarMonth.valueInteger)
        : null,
      solar_power_w: solarPower ? String(solarPower.valueInteger) : null,
    },
    series: {
      grid_daily: gridDaily.map((row) => ({
        date: row.date,
        kwh: whToKwhString(row.valueWh),
        charge_cny:
          row.chargeCents === null ? null : centsToCnyString(row.chargeCents),
        charge_quality: row.chargeQuality,
        source_updated_at: row.sourceUpdatedAt,
      })),
      solar_daily: solarDaily.map((row) => ({
        date: row.date,
        kwh: whToKwhString(row.valueWh),
        source_updated_at: row.sourceUpdatedAt,
      })),
      grid_monthly: [...monthlyByMonth.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([month, value]) => ({
          month,
          kwh: value.kwh ?? null,
          charge_cny: value.chargeCny ?? null,
          source_updated_at: value.sourceUpdatedAt,
        })),
      solar_monthly: solarMonthly,
      grid_tou_daily: gridTouDaily.map((row) => ({
        date: row.date,
        valley_kwh: whToKwhString(row.valleyWh),
        flat_kwh: whToKwhString(row.flatWh),
        peak_kwh: whToKwhString(row.peakWh),
        tip_kwh: whToKwhString(row.tipWh),
        consistency_status: row.consistencyStatus,
        source_updated_at: row.sourceUpdatedAt,
      })),
    },
    freshness: {
      state_grid: latestSourceState(
        [...gridDaily, ...gridMonthly, gridCurrent].filter(Boolean) as Array<{
          sourceUpdatedAt: string;
          collectedAt: string;
          quality: PersistedQuality;
        }>,
        freshnessTtls.gridTtlMs,
        generatedAt,
      ),
      xiaomi_home: liveSourceState(
        // Which of these readings decide the source's health is defined once in
        // domain/source-health.ts (the month total is a reference metric: its
        // absence shows as — and never decides whether the source is healthy).
        healthReadings({
          solar_energy_today: solarToday,
          solar_energy_month: solarMonth,
          solar_power_now: solarPower,
        }),
        freshnessTtls.xiaomiTtlMs,
        generatedAt,
      ),
    },
    sync: {
      last_sync_run_id: null,
      status: "idle" as const,
      last_success_at: null,
    },
    calendar: {
      grid_daily_window: buildFullHistoryShanghaiCalendarWindow(
        gridDaily.map((row) => ({
          date: row.date,
          valueWh: row.valueWh,
          sourceUpdatedAt: row.sourceUpdatedAt,
        })),
        generatedAt,
        gridDaily.at(-1)?.date ?? null,
      ),
      solar_daily_window: buildFullHistoryShanghaiCalendarWindow(
        solarDaily.map((row) => ({
          date: row.date,
          valueWh: row.valueWh,
          sourceUpdatedAt: row.sourceUpdatedAt,
        })),
        generatedAt,
        solarCompleteThrough,
      ),
    },
    account: {
      balance_cny: gridBalance
        ? centsToCnyString(gridBalance.balanceCents)
        : null,
      history_owe_cny:
        gridBalance?.historyOweCents != null
          ? centsToCnyString(gridBalance.historyOweCents)
          : null,
      penalty_cny:
        gridBalance?.penaltyCents != null
          ? centsToCnyString(gridBalance.penaltyCents)
          : null,
      balance_date: gridBalance?.balanceDate ?? null,
      severity: balanceSeverity(
        gridBalance?.historyOweCents ?? null,
        gridBalance?.penaltyCents ?? null,
      ),
      source_updated_at: gridBalance?.sourceUpdatedAt ?? null,
    },
    tou: {
      month: touPresent ? latestTouMonth : null,
      valley_kwh: touPresent ? whToKwhString(touAggregate.valleyWh) : null,
      flat_kwh: touPresent ? whToKwhString(touAggregate.flatWh) : null,
      peak_kwh: touPresent ? whToKwhString(touAggregate.peakWh) : null,
      tip_kwh: touPresent ? whToKwhString(touAggregate.tipWh) : null,
      valley_percent: touAggregate.valleyPercent,
      flat_percent: touAggregate.flatPercent,
      peak_percent: touAggregate.peakPercent,
      tip_percent: touAggregate.tipPercent,
    },
    yearly: {
      year: gridEnergyYear
        ? shanghaiDateForInstant(
            new Date(gridEnergyYear.sourceUpdatedAt),
          ).slice(0, 4)
        : null,
      grid_energy_year_kwh: gridEnergyYear
        ? whToKwhString(gridEnergyYear.valueInteger)
        : null,
      grid_charge_year_cny: gridChargeYear
        ? centsToCnyString(gridChargeYear.valueInteger)
        : null,
      source_updated_at:
        gridEnergyYear?.sourceUpdatedAt ??
        gridChargeYear?.sourceUpdatedAt ??
        null,
    },
    inverter: {
      temperature_c: inverterTemperature
        ? tenthsCToCelsiusString(inverterTemperature.valueInteger)
        : null,
      source_updated_at: inverterTemperature?.sourceUpdatedAt ?? null,
      small_inverter_missing: repository.getSolarSmallInverterMissing(subjectId),
    },
    domains: [
      {
        id: "state-grid" as const,
        href: "/energy/state-grid",
        title: "国家用电",
        primary: {
          key: "grid_energy_month_current",
          value: gridCurrent ? whToKwhString(gridCurrent.valueInteger) : null,
          unit: "度",
          observed_at: gridCurrent?.sourceUpdatedAt ?? null,
        },
        secondary: [
          {
            key: "grid_energy_daily",
            value: gridDaily.at(-1)
              ? whToKwhString(gridDaily.at(-1)!.valueWh)
              : null,
            unit: "度",
            observed_at: gridDaily.at(-1)?.sourceUpdatedAt ?? null,
          },
        ],
      },
      {
        id: "solar-inverter" as const,
        href: "/energy/solar-inverter",
        title: "逆变器功率",
        primary: {
          key: "solar_power_now",
          value: solarPower ? String(solarPower.valueInteger) : null,
          unit: "W",
          observed_at: solarPower?.sourceUpdatedAt ?? null,
        },
        secondary: [
          {
            key: "solar_energy_today",
            value: solarToday ? whToKwhString(solarToday.valueInteger) : null,
            unit: "度",
            observed_at: solarToday?.sourceUpdatedAt ?? null,
          },
          {
            key: "solar_energy_month",
            value: solarMonth ? whToKwhString(solarMonth.valueInteger) : null,
            unit: "度",
            observed_at: solarMonth?.sourceUpdatedAt ?? null,
          },
        ],
      },
      ...(solarForecastCard
        ? [
            {
              id: "solar-forecast" as const,
              href: "/energy/solar-forecast",
              title: "太阳能发电预测",
              // Below the measured-mode sample threshold there is honestly no kWh
              // figure to show; the primary metric degrades to the sunshine-hours
              // condition instead of a fabricated number. observed_at is null
              // (not generatedAt.toISOString()) because the lean card carries no
              // per-metric source timestamp of its own -- wall-clock "now" would
              // both misrepresent when the forecast was actually fetched and,
              // being embedded in the hashed payload below, would make
              // snapshot_version churn on every call even when nothing changed.
              primary:
                solarForecastCard.predicted_kwh !== null
                  ? {
                      key: "solar_forecast_tomorrow_kwh",
                      value: solarForecastCard.predicted_kwh,
                      unit: "度",
                      observed_at: null,
                    }
                  : {
                      key: "solar_forecast_tomorrow_sunshine_hours",
                      value:
                        solarForecastCard.sunshine_hours !== null
                          ? String(solarForecastCard.sunshine_hours)
                          : null,
                      unit: "小时",
                      observed_at: null,
                    },
              secondary: [
                {
                  key: "solar_forecast_condition",
                  value: solarForecastCard.condition_label,
                  unit: "",
                  observed_at: null,
                },
              ],
            },
          ]
        : []),
    ],
    realtime: {
      // PLAN_UI_FIX_5 §2.1: the repository read is now by-time (listSince),
      // which returns the full ~3.4k-sample 24h window, not a pre-bounded
      // count -- downsamplePowerSamples is what makes that shippable as
      // JSON. metric/unit are filtered first because realtimeSamples is a
      // generic MeasurementSample list; the query already scopes to
      // solar_power_now, this is defence-in-depth against a future caller
      // passing a broader set.
      solar_power_samples: downsamplePowerSamples(
        realtimeSamples.filter(
          (sample) =>
            sample.metric === "solar_power_now" && sample.unit === "w",
        ),
      ).map((sample) => ({
        observed_at: sample.observedAt,
        value_integer: sample.valueInteger,
        unit: "w" as const,
        source_updated_at: sample.sourceUpdatedAt,
      })),
      // PLAN_UI_FIX_5 §2.4: only present when at least one of the window's
      // two calendar dates actually has a forecast row -- an empty array
      // would be indistinguishable from "fetched, but no daylight data",
      // when the honest state here is "never fetched at all".
      ...(daylight.length > 0 ? { daylight } : {}),
    },
    ...(solarForecastCard ? { solar_forecast_card: solarForecastCard } : {}),
  };
  const stablePayload = JSON.stringify({
    ...payload,
    generated_at: undefined,
    freshness: {
      state_grid: { ...payload.freshness.state_grid, collected_at: undefined },
      xiaomi_home: {
        ...payload.freshness.xiaomi_home,
        collected_at: undefined,
      },
    },
  });
  const snapshot = {
    ...payload,
    snapshot_version: createHash("sha256").update(stablePayload).digest("hex"),
  };
  return dashboardSnapshotSchema.parse(snapshot);
}
