// The one place that says which readings decide whether a data source is
// healthy. Three code paths used to each carry their own hand-written list of
// that (the 15-minute refresh in refresh-energy-data.ts, the live-stream check
// in realtime-ingestion.ts, the freshness calculation in dashboard-snapshot.ts),
// so a rule change had to be remembered three times and was in fact forgotten
// once: the month total was dropped from two of them and kept in the third,
// leaving the status pill saying "1 abnormal" while the dashboard said ok.
//
// Each metric is either
//   health    - missing or broken means the source itself has a problem
//   reference - missing or broken only affects that metric's own display
//
// SOURCE_METRICS is a Record over the whole SourceMetric union, in the same
// spirit as DEGRADES_REFRESH in refresh-outcome.ts: adding a metric to the
// union without classifying it here is a compile error, and there is no
// default role for it to fall into.

export type HealthSource = "state_grid" | "xiaomi_home";

export type SourceMetric =
  | "grid_energy_daily"
  | "grid_energy_monthly"
  | "grid_energy_month_current"
  | "grid_tou_daily"
  | "grid_balance"
  | "grid_energy_year_current"
  | "grid_charge_year_current"
  | "solar_power_now"
  | "solar_energy_today"
  | "solar_energy_month"
  | "solar_energy_monthly"
  | "solar_energy_daily"
  | "solar_energy_daily_history"
  | "solar_power_watchdog"
  | "inverter_temperature"
  | "solar_daily_guard";

export type MetricHealthRole = "health" | "reference";

export const SOURCE_METRICS: Record<SourceMetric, { source: HealthSource; role: MetricHealthRole }> = {
  // state_grid: every metric keeps deciding health, exactly as before. The
  // optional ones (balance, yearly) report not_configured when absent, which
  // never degrades, so they need no special role.
  grid_energy_daily: { source: "state_grid", role: "health" },
  grid_energy_monthly: { source: "state_grid", role: "health" },
  grid_energy_month_current: { source: "state_grid", role: "health" },
  grid_tou_daily: { source: "state_grid", role: "health" },
  grid_balance: { source: "state_grid", role: "health" },
  grid_energy_year_current: { source: "state_grid", role: "health" },
  grid_charge_year_current: { source: "state_grid", role: "health" },

  // xiaomi_home: live power and today's total are what "the inverter source is
  // connected and its readings are current" means.
  solar_power_now: { source: "xiaomi_home", role: "health" },
  solar_energy_today: { source: "xiaomi_home", role: "health" },
  solar_energy_daily: { source: "xiaomi_home", role: "health" },
  solar_power_watchdog: { source: "xiaomi_home", role: "health" },
  inverter_temperature: { source: "xiaomi_home", role: "health" },
  // A reportable rejection of mis-sourced daily candidates (refresh-outcome.ts).
  solar_daily_guard: { source: "xiaomi_home", role: "health" },

  // The month total is derived from cloud history that can have holes (a day
  // the cloud has no record for makes the HA template go unavailable). The
  // household decided (2026-10-21) not to chase cloud gaps: it shows "—" and
  // is not a source fault. solar_energy_monthly is the same HA entity
  // snapshotted per month, so it follows the same rule.
  solar_energy_month: { source: "xiaomi_home", role: "reference" },
  solar_energy_monthly: { source: "xiaomi_home", role: "reference" },
  // An optional entity (configuration.yaml customization): a deployment
  // without it must not read as unhealthy, and its history only feeds the
  // calendar.
  solar_energy_daily_history: { source: "xiaomi_home", role: "reference" },
};

export function decidesSourceHealth(metric: SourceMetric): boolean {
  return SOURCE_METRICS[metric].role === "health";
}

/** The subset of `metrics` whose condition decides their source's health. */
export function healthMetricsAmong<K extends SourceMetric>(metrics: readonly K[]): K[] {
  return metrics.filter(decidesSourceHealth);
}

/** Values of a per-metric readings record, restricted to health metrics. */
export function healthReadings<K extends SourceMetric, V>(readings: Record<K, V>): V[] {
  return healthMetricsAmong(Object.keys(readings) as K[]).map((key) => readings[key]);
}

/** The outcomes that count towards their source's health (refresh path). */
export function healthOutcomes<T extends { metric: SourceMetric }>(outcomes: readonly T[]): T[] {
  return outcomes.filter((outcome) => decidesSourceHealth(outcome.metric));
}
