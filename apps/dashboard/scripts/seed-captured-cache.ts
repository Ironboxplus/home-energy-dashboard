import process from "node:process";
process.loadEnvFile(".env.local");

import capture from "../tests/fixtures/ha-live-capture.json";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import { getServerEnvironment } from "@/server/env";
import { parseGridBalanceState, parseGridCurrentMonthState, parseGridDailyState, parseGridMonthlyState, parseGridTouDaily, parseGridYearlyChargeState, parseGridYearlyEnergyState } from "@/server/home-assistant/state-grid-adapter";
import { parseXiaomiDailyStatistics, parseXiaomiEnergyState, parseXiaomiPowerState, parseXiaomiTemperatureState } from "@/server/home-assistant/xiaomi-energy-adapter";
import { loadEntityMap } from "@/server/config/entity-map";
import { shanghaiDateForInstant } from "@/domain/time";
import { storageUnit } from "@/domain/energy";
import { assertSeedableDatabase } from "./lib/seed-guard";

const environment = getServerEnvironment();
assertSeedableDatabase(environment.DASHBOARD_DB_PATH, process.env);
const map = loadEntityMap(environment.DASHBOARD_ENTITY_MAP_PATH);
const database = createDatabase(environment.DASHBOARD_DB_PATH);
try {
  migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
  const repository = new EnergyRepository(database);
  const collectedAt = capture.provenance.captured_at;
  const daily = parseGridDailyState(capture.states.grid_daily);
  const monthly = parseGridMonthlyState(capture.states.grid_month_usage);
  let current: ReturnType<typeof parseGridCurrentMonthState> | null = null;
  try { current = parseGridCurrentMonthState(capture.states.grid_current_month); }
  catch { /* The real first-of-month capture can legitimately be unknown. */ }
  const solarToday = parseXiaomiEnergyState(capture.states.solar_energy_today);
  const solarMonth = parseXiaomiEnergyState(capture.states.solar_energy_month);
  const solarPower = parseXiaomiPowerState(capture.states.solar_power_now);
  const solarDaily = parseXiaomiDailyStatistics(capture.solar_energy_statistics, capture.states.solar_energy_today.entity_id);
  solarDaily.push({ date: shanghaiDateForInstant(new Date(collectedAt)), valueWh: solarToday.valueWh, sourceEntityId: solarToday.sourceEntityId, sourceUpdatedAt: solarToday.sourceUpdatedAt });
  // HA's Recorder statistics API only returned a single bucket in this
  // offline fixture capture, so a freshly seeded local database would never
  // accumulate a real `complete_through` anchor and could never exercise
  // the 未接入 (before-entity-existed) vs 数据缺失/待出 day-cell distinction
  // end-to-end locally. This one extra historical day is a seed-only
  // synthetic backfill (clearly not from the real HA capture) added solely
  // so local Playwright runs can demonstrate that real, already-tested
  // domain behavior (see tests/domain/multi-month-calendar.test.ts
  // dayCellDisplayStatus) against a real rendered page.
  const backfillAnchorDate = shanghaiDateForInstant(new Date(new Date(collectedAt).getTime() - 5 * 86_400_000));
  solarDaily.push({ date: backfillAnchorDate, valueWh: 6_400, sourceEntityId: solarToday.sourceEntityId, sourceUpdatedAt: `${backfillAnchorDate}T18:00:00.000Z` });
  // Same idea, one calendar month further back, for state_grid: the real
  // grid_daily capture's own daily_history covers exactly one calendar month
  // (2026-08-01..2026-08-31 -- see its own latest_date attribute), so without
  // this, July has a real *monthly* total (from grid_month_usage below) but
  // zero daily rows -- buildMonthlyTimeline (domain/presentation/multi-
  // month-calendar.ts) renders that as a settled *summary* block with no
  // 展开/收起每日明细 toggle at all, one calendar month short of what
  // tests/e2e/multi-month-calendar.spec.ts's "the newest two months with
  // readings open expanded" test needs: defaultExpandedMonths only ever
  // pins/expands `daily` blocks with observedDays > 0, and it needs TWO of
  // them (August, already real, plus this). One synthetic day at the
  // July/August boundary is enough to flip July into a real daily block; its
  // own chargeCents stays null exactly like the solar backfill above, so
  // monthChargeCny still falls back to July's real settled bill (¥20.28,
  // from the real captured grid_month_usage history) rather than inventing a
  // number for it.
  const gridBackfillAnchorDate = shanghaiDateForInstant(new Date(new Date(collectedAt).getTime() - 32 * 86_400_000));
  // The real captured `grid_daily` fixture already embeds the per-day
  // valley/flat/peak/tip split inside daily_history (August 2026), so the
  // TOU seed below is real captured data, not fabricated.
  const tou = parseGridTouDaily(capture.states.grid_daily);

  // grid_balance / grid_energy_year / grid_charge_year / inverter_temperature
  // are not present in tests/fixtures/ha-live-capture.json (captured before
  // these entities were mapped). For local Playwright seeding only, they are
  // constructed here as plausible-but-synthetic HA state objects, through
  // generic placeholder entity ids that mirror config/entity-map.example.json
  // — never a real device/entity id. Unlike the daily kWh series above (a
  // real captured energy measurement), a prepaid account balance and annual
  // electricity spend are household financial state, not just a
  // measurement, so the amounts below are made up for exercising the render
  // paths only and are not the household's real figures. Plug temperature
  // stays within the real device's documented normal operating range
  // (see PLAN_REFACTOR.MD 1.6) since it is a plain measurement, not
  // financial data.
  const balanceState = {
    entity_id: "sensor.example_state_grid_balance",
    state: "128.50",
    last_updated: collectedAt,
    attributes: { unit_of_measurement: "CNY", account_type: "prepaid", history_owe: 0, penalty: 0, balance_date: shanghaiDateForInstant(new Date(collectedAt)) },
  };
  const yearlyEnergyState = {
    entity_id: "sensor.example_state_grid_energy_year",
    state: "600.0",
    last_updated: collectedAt,
    attributes: { unit_of_measurement: "kWh", billing_year: 2026 },
  };
  const yearlyChargeState = {
    entity_id: "sensor.example_state_grid_charge_year",
    state: "312.00",
    last_updated: collectedAt,
    attributes: { unit_of_measurement: "CNY", billing_year: 2026 },
  };
  const temperatureState = {
    entity_id: "sensor.example_xiaomi_plug_temperature",
    state: "52.3",
    last_updated: collectedAt,
    attributes: { unit_of_measurement: "°C", device_class: "temperature" },
  };
  const balance = parseGridBalanceState(balanceState);
  const yearlyEnergy = parseGridYearlyEnergyState(yearlyEnergyState);
  const yearlyCharge = parseGridYearlyChargeState(yearlyChargeState);
  const temperature = parseXiaomiTemperatureState(temperatureState);

  const dailyWithGridBackfill = [
    ...daily,
    {
      date: gridBackfillAnchorDate,
      valueWh: 1_300,
      chargeCents: null,
      chargeQuality: "missing" as const,
      sourceEntityId: daily[0]!.sourceEntityId,
      sourceUpdatedAt: `${gridBackfillAnchorDate}T18:00:00.000Z`,
    },
  ];
  repository.upsertDailyWithTou(
    dailyWithGridBackfill.map((row) => ({ source: "state_grid" as const, subjectId: map.subject_id, metric: "grid_energy_daily" as const, sourceEntityId: row.sourceEntityId, date: row.date, valueWh: row.valueWh, chargeCents: row.chargeCents, chargeQuality: row.chargeQuality, sourceUpdatedAt: row.sourceUpdatedAt, collectedAt, quality: "ok" as const })),
    tou.map((row) => ({ source: "state_grid" as const, subjectId: map.subject_id, date: row.date, valleyWh: row.valleyWh, flatWh: row.flatWh, peakWh: row.peakWh, tipWh: row.tipWh, consistencyStatus: row.consistencyStatus, sourceEntityId: row.sourceEntityId, sourceUpdatedAt: row.sourceUpdatedAt, collectedAt, quality: "ok" as const })),
  );
  repository.upsertDaily(
    solarDaily.map((row) => ({ source: "xiaomi_home" as const, subjectId: map.subject_id, metric: "solar_energy_daily" as const, sourceEntityId: row.sourceEntityId, date: row.date, valueWh: row.valueWh, chargeCents: null, chargeQuality: "missing" as const, sourceUpdatedAt: row.sourceUpdatedAt, collectedAt, quality: "ok" as const })),
  );
  repository.upsertGridBalance({ source: "state_grid", subjectId: map.subject_id, balanceCents: balance.balanceCents, historyOweCents: balance.historyOweCents, penaltyCents: balance.penaltyCents, balanceDate: balance.balanceDate, accountType: balance.accountType, sourceEntityId: balance.sourceEntityId, sourceUpdatedAt: balance.sourceUpdatedAt, collectedAt, quality: "ok" });
  repository.upsertMonthly([
    ...monthly.flatMap((row) => [
      { source: "state_grid" as const, subjectId: map.subject_id, metric: "grid_energy_monthly" as const, sourceEntityId: row.sourceEntityId, month: row.month, valueInteger: row.usageWh, unit: "wh" as const, sourceUpdatedAt: row.sourceUpdatedAt, collectedAt, quality: "ok" as const },
      { source: "state_grid" as const, subjectId: map.subject_id, metric: "grid_charge_monthly" as const, sourceEntityId: row.sourceEntityId, month: row.month, valueInteger: row.chargeCents, unit: "cents" as const, sourceUpdatedAt: row.sourceUpdatedAt, collectedAt, quality: "ok" as const },
    ]),
    { source: "xiaomi_home" as const, subjectId: map.subject_id, metric: "solar_energy_monthly" as const, sourceEntityId: solarMonth.sourceEntityId, month: shanghaiDateForInstant(new Date(collectedAt)).slice(0, 7), valueInteger: solarMonth.valueWh, unit: storageUnit.wh, sourceUpdatedAt: solarMonth.sourceUpdatedAt, collectedAt, quality: "ok" as const },
  ]);
  repository.upsertLatest([
    ...(current ? [{ source: "state_grid" as const, subjectId: map.subject_id, metric: "grid_energy_month_current" as const, sourceEntityId: current.sourceEntityId, valueInteger: current.valueWh, unit: "wh" as const, sourceUpdatedAt: current.sourceUpdatedAt, collectedAt, quality: "ok" as const }] : []),
    { source: "xiaomi_home", subjectId: map.subject_id, metric: "solar_energy_today", sourceEntityId: solarToday.sourceEntityId, valueInteger: solarToday.valueWh, unit: "wh", sourceUpdatedAt: solarToday.sourceUpdatedAt, collectedAt, quality: "ok" },
    { source: "xiaomi_home", subjectId: map.subject_id, metric: "solar_energy_month", sourceEntityId: solarMonth.sourceEntityId, valueInteger: solarMonth.valueWh, unit: "wh", sourceUpdatedAt: solarMonth.sourceUpdatedAt, collectedAt, quality: "ok" },
    { source: "xiaomi_home", subjectId: map.subject_id, metric: "solar_power_now", sourceEntityId: solarPower.sourceEntityId, valueInteger: solarPower.valueW, unit: "w", sourceUpdatedAt: solarPower.sourceUpdatedAt, collectedAt, quality: "ok" },
    { source: "state_grid", subjectId: map.subject_id, metric: "grid_energy_year_current", sourceEntityId: yearlyEnergy.sourceEntityId, valueInteger: yearlyEnergy.valueWh, unit: "wh", sourceUpdatedAt: yearlyEnergy.sourceUpdatedAt, collectedAt, quality: "ok" },
    { source: "state_grid", subjectId: map.subject_id, metric: "grid_charge_year_current", sourceEntityId: yearlyCharge.sourceEntityId, valueInteger: yearlyCharge.valueCents, unit: "cents", sourceUpdatedAt: yearlyCharge.sourceUpdatedAt, collectedAt, quality: "ok" },
    { source: "xiaomi_home", subjectId: map.subject_id, metric: "inverter_temperature", sourceEntityId: temperature.sourceEntityId, valueInteger: temperature.valueCTenths, unit: storageUnit.celsiusTenths, sourceUpdatedAt: temperature.sourceUpdatedAt, collectedAt, quality: "ok" },
  ]);
  process.stdout.write(`Seeded ${daily.length} real captured state_grid days plus 1 synthetic July backfill day (plus ${tou.length} TOU rows, balance, yearly totals, and plug temperature) into ${environment.DASHBOARD_DB_PATH}.\n`);
} finally {
  database.close();
}
