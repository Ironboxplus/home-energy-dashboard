import "server-only";

import type { DashboardSnapshot } from "@/contracts/dashboard";
import { powerWindowStart } from "@/domain/power-window";
import { loadEntityMap } from "@/server/config/entity-map";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import { MeasurementSampleRepository } from "@/server/db/repositories/measurement-sample-repository";
import { SyncRunRepository } from "@/server/db/repositories/sync-run-repository";
import { getServerEnvironment } from "@/server/env";
import { buildDashboardSnapshot } from "@/server/services/dashboard-snapshot";
import { buildSolarForecastAssemblyInput } from "@/server/services/get-solar-forecast";
import { buildSolarForecastCard } from "@/domain/presentation/solar-forecast-presentation";
import { refreshEnergyData, type RefreshResult } from "@/server/services/refresh-energy-data";

export class NoCachedDashboardDataError extends Error {
  constructor() {
    super("No successful Home Assistant data has been cached yet");
    this.name = "NoCachedDashboardDataError";
  }
}

export async function getDashboardSnapshot(): Promise<DashboardSnapshot> {
  const environment = getServerEnvironment();
  const entityMap = loadEntityMap(environment.DASHBOARD_ENTITY_MAP_PATH);
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
  const repository = new EnergyRepository(database);
  const noCache = !repository.hasDashboardData(entityMap.subject_id);
  database.close();
  if (noCache) {
    await refreshEnergyData();
  }
  return readCachedDashboardSnapshot();
}

export function readCachedDashboardSnapshot(): DashboardSnapshot {
  const environment = getServerEnvironment();
  const entityMap = loadEntityMap(environment.DASHBOARD_ENTITY_MAP_PATH);
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    const repository = new EnergyRepository(database);
    if (!repository.hasDashboardData(entityMap.subject_id)) {
      throw new NoCachedDashboardDataError();
    }
    const now = new Date();
    // The solar-forecast assembly is best-effort: a missing/invalid solar
    // config or empty forecast tables must never take down the whole
    // dashboard snapshot, only omit the third card and the night shading
    // that PLAN_UI_FIX_5 §2.4 also reads off it (below).
    const solarForecastAssembly = (() => {
      try {
        return buildSolarForecastAssemblyInput(database, environment, now);
      } catch {
        return null;
      }
    })();
    const solarForecastCard = solarForecastAssembly ? buildSolarForecastCard(solarForecastAssembly) : null;
    const snapshot = buildDashboardSnapshot(repository, entityMap.subject_id, now, {
      gridTtlMs: environment.GRID_TTL_SECONDS * 1_000,
      xiaomiTtlMs: environment.XIAOMI_TTL_SECONDS * 1_000,
    },
    // PLAN_UI_FIX_5 §2.1: by time, not by a fixed row count -- a
    // count-bounded slice covers however long the inverter happened to be
    // quiet for (see power-window.ts and listSince's own comment), which is
    // exactly the drift that used to make the chart's heading a moving
    // "近n小时".
    new MeasurementSampleRepository(database).listSince("xiaomi_home", entityMap.subject_id, "solar_power_now", powerWindowStart(now), 16_384),
    solarForecastCard,
    // Already read out of the same assembly input above -- never a second
    // SQLite connection just for sunrise/sunset (PLAN_UI_FIX_5 §2.4).
    solarForecastAssembly?.forecastDaily.map((row) => ({ date: row.date, sunrise: row.sunrise, sunset: row.sunset })) ?? []);
    const syncRuns = new SyncRunRepository(database);
    const latest = syncRuns.latest();
    return { ...snapshot, sync: { last_sync_run_id: latest?.id ?? null, status: latest?.status === "running" ? "running" : latest?.status === "failed" ? "failed" : latest?.status === "succeeded" ? "succeeded" : "idle", last_success_at: syncRuns.lastSuccessAt() } };
  } finally {
    database.close();
  }
}

export function refreshDashboardInBackground(): Promise<RefreshResult> {
  return refreshEnergyData();
}
