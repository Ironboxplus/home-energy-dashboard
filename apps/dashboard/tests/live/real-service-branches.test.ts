import { afterEach, describe, expect, it } from "vitest";
import process from "node:process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEntityMap } from "@/server/config/entity-map";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { SyncRunRepository } from "@/server/db/repositories/sync-run-repository";
import { NoCachedDashboardDataError, getDashboardSnapshot, readCachedDashboardSnapshot, refreshDashboardInBackground } from "@/server/services/get-dashboard-snapshot";
import { refreshEnergyData } from "@/server/services/refresh-energy-data";

process.loadEnvFile(".env.local");

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };

function requireLiveConfiguration(): void {
  if (!process.env.HA_TOKEN_FILE || !process.env.HA_BASE_URL || !process.env.DASHBOARD_ENTITY_MAP_PATH) {
    throw new Error("Live service branch coverage requires HA_BASE_URL, HA_TOKEN_FILE and DASHBOARD_ENTITY_MAP_PATH.");
  }
}

async function configureTemporaryRuntime(name: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), `home-energy-${name}-`));
  temporaryDirectories.push(directory);
  process.env.DASHBOARD_DB_PATH = join(directory, "home-energy.db");
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3100";
  return directory;
}

afterEach(async () => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnvironment)) delete process.env[key];
  }
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

describe("live dashboard service branches", () => {
  it("handles an empty disk cache, first live fill, single-flight callers and later cache reads", async () => {
    requireLiveConfiguration();
    await configureTemporaryRuntime("live-service-cache");

    expect(() => readCachedDashboardSnapshot()).toThrow(NoCachedDashboardDataError);
    const first = await getDashboardSnapshot();
    const [leader, follower] = await Promise.all([refreshEnergyData(), refreshDashboardInBackground()]);
    const refreshed = readCachedDashboardSnapshot();
    const cached = await getDashboardSnapshot();

    expect(first.summary.solar_energy_today_kwh).toMatch(/^\d+(\.\d+)?$/);
    expect(first.summary.solar_energy_month_kwh).toMatch(/^\d+(\.\d+)?$/);
    expect(first.summary.solar_power_w).toMatch(/^\d+$/);
    // Widened from a fixed 30-day lookback to the full accumulated history
    // (see src/domain/calendar.ts buildFullHistoryShanghaiCalendarWindow): a
    // live run against real production HA/SQLite must not pin an exact day
    // count that will drift as more real days accumulate.
    expect(first.calendar?.grid_daily_window.period_type).toBe("full_history");
    expect(first.calendar?.grid_daily_window.cells.length).toBeGreaterThanOrEqual(30);
    expect(leader.syncRunId).toBe(follower.syncRunId);
    // A second real HA refresh may legitimately change power, energy, or freshness
    // status. The cache assertion is that a subsequent read does not refresh again,
    // not that live data must remain byte-identical to the first fill.
    expect(cached.snapshot_version).toBe(refreshed.snapshot_version);
  }, 60_000);

  it("records an actual HA 404 as a partial metric while retaining the live Xiaomi source in real SQLite", async () => {
    requireLiveConfiguration();
    const directory = await configureTemporaryRuntime("live-service-failure");
    const originalMap = loadEntityMap(process.env.DASHBOARD_ENTITY_MAP_PATH!);
    const unavailableMapPath = join(directory, "unavailable-entity-map.json");
    await writeFile(unavailableMapPath, JSON.stringify({
      ...originalMap,
      entities: { ...originalMap.entities, grid_daily: "sensor.__dashboard_refresh_failure_probe__" },
    }), "utf8");
    process.env.DASHBOARD_ENTITY_MAP_PATH = unavailableMapPath;

    const result = await refreshEnergyData();
    expect(result.metricOutcomes).toContainEqual({ source: "state_grid", metric: "grid_energy_daily", status: "unavailable" });
    expect(result.metricOutcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "xiaomi_home", metric: "solar_power_now", status: "updated" }),
    ]));
    const database = createDatabase(process.env.DASHBOARD_DB_PATH!);
    try {
      migrateDatabase(database, process.env.DASHBOARD_MIGRATIONS_DIR!);
      expect(new SyncRunRepository(database).latest()).toMatchObject({ status: "succeeded" });
    } finally {
      database.close();
    }
  }, 30_000);
});
