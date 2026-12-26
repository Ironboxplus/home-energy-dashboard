import type { PersistedQuality } from "@/domain/freshness";

export const storageUnit = {
  wh: "wh",
  cents: "cents",
  watts: "w",
  celsiusTenths: "celsius_tenths",
} as const;

export type EnergySource = "state_grid" | "xiaomi_home";
export type DailyEnergyRecord = {
  source: EnergySource;
  subjectId: string;
  metric: "grid_energy_daily" | "solar_energy_daily";
  sourceEntityId: string;
  date: string;
  valueWh: number;
  chargeCents: number | null;
  chargeQuality: "ok" | "estimated" | "missing";
  sourceUpdatedAt: string;
  collectedAt: string;
  quality: PersistedQuality;
};

// solar_energy_monthly widens this beyond state_grid: the Miot `Energy Month`
// value is snapshotted into a monthly row every refresh so it accumulates its
// own history the same way grid_energy_monthly does, starting 2026-09.
export type MonthlyEnergyRecord = {
  source: EnergySource;
  subjectId: string;
  metric: "grid_energy_monthly" | "grid_charge_monthly" | "solar_energy_monthly";
  sourceEntityId: string;
  month: string;
  valueInteger: number;
  unit: "wh" | "cents";
  sourceUpdatedAt: string;
  collectedAt: string;
  quality: PersistedQuality;
};

export type LatestMeasurement = {
  source: EnergySource;
  subjectId: string;
  metric: "grid_energy_month_current" | "solar_energy_today" | "solar_energy_month" | "solar_power_now"
    | "grid_energy_year_current" | "grid_charge_year_current" | "inverter_temperature";
  sourceEntityId: string;
  valueInteger: number;
  unit: "wh" | "w" | "cents" | "celsius_tenths";
  sourceUpdatedAt: string;
  collectedAt: string;
  quality: PersistedQuality;
};

// Time-of-use split for a single day, stored alongside (and in the same
// transaction as) the day's grid_energy_daily row so the two never drift out
// of sync. `consistencyQuality` records whether valley+flat+peak+tip matched
// `usage` within tolerance at collection time; it never silently discards a
// mismatching row.
export type GridTouDailyRecord = {
  source: "state_grid";
  subjectId: string;
  date: string;
  valleyWh: number;
  flatWh: number;
  peakWh: number;
  tipWh: number;
  consistencyStatus: "ok" | "mismatch";
  sourceEntityId: string;
  sourceUpdatedAt: string;
  collectedAt: string;
  quality: PersistedQuality;
};

// One row per subject: the account's current prepaid balance plus any owed
// history/penalty amounts. `historyOweCents`/`penaltyCents` are nullable
// because the source entity may not always report them; null must never be
// treated as a real zero when computing severity.
export type GridBalanceRecord = {
  source: "state_grid";
  subjectId: string;
  balanceCents: number;
  historyOweCents: number | null;
  penaltyCents: number | null;
  balanceDate: string | null;
  accountType: string | null;
  sourceEntityId: string;
  sourceUpdatedAt: string;
  collectedAt: string;
  quality: PersistedQuality;
};
