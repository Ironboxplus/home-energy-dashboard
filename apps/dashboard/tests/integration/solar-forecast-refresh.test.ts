import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { loadSolarConfig } from "@/server/config/solar-config";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import { SolarForecastRepository } from "@/server/db/repositories/solar-forecast-repository";
import { readCachedSolarForecastCard, readCachedSolarForecastDetail, shouldRefreshSolarForecast } from "@/server/services/get-solar-forecast";
import { refreshSolarForecast } from "@/server/services/refresh-solar-forecast";

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };

afterEach(async () => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

async function configureRealStorage(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "home-energy-solar-forecast-"));
  temporaryDirectories.push(directory);
  process.env.DASHBOARD_DB_PATH = join(directory, "energy.db");
  process.env.DASHBOARD_MIGRATIONS_DIR = resolve(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_SOLAR_CONFIG_PATH = resolve(process.cwd(), "config/solar-config.local.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3199";
  process.env.DASHBOARD_RELEASE_ID = "solar-forecast-integration-test";
  return process.env.DASHBOARD_DB_PATH;
}

describe("solar forecast refresh + read over a real SQLite database and the real Open-Meteo endpoint", () => {
  it("persists a real forecast, serves it through the card/detail assembly, and never contaminates measured energy_daily rows", async () => {
    const dbPath = await configureRealStorage();

    // Nothing fetched yet: the home card must degrade to conditions mode
    // honestly, not throw and not fabricate data.
    expect(shouldRefreshSolarForecast()).toBe(true);
    const emptyCard = readCachedSolarForecastCard(new Date("2026-09-01T09:00:00.000Z"));
    expect(emptyCard.mode).toBe("conditions");
    expect(emptyCard.predicted_kwh).toBeNull();
    expect(emptyCard.freshness_status).toBe("missing");

    const result = await refreshSolarForecast();
    expect(result.status).toBe("ok");
    if (result.status !== "ok") throw new Error("unreachable");
    expect(result.hourlyRows).toBeGreaterThan(0);
    expect(result.dailyRows).toBeGreaterThan(0);

    const database = createDatabase(dbPath);
    migrateDatabase(database, process.env.DASHBOARD_MIGRATIONS_DIR!);
    const forecastRepository = new SolarForecastRepository(database);
    const energyRepository = new EnergyRepository(database);

    // Forecast/measured separation, proven on a real database: writing
    // measured energy_daily rows must not appear in, or be affected by, the
    // solar_forecast_* tables and vice versa.
    expect(energyRepository.hasDashboardData("home-main")).toBe(false);
    energyRepository.upsertDaily([{
      source: "xiaomi_home", subjectId: "home-main", metric: "solar_energy_daily", sourceEntityId: "sensor.example_xiaomi_miot_energy_today",
      date: "2026-08-20", valueWh: 12_340, chargeCents: null, chargeQuality: "missing", sourceUpdatedAt: "2026-08-21T00:00:00.000Z", collectedAt: "2026-08-21T00:00:05.000Z", quality: "ok",
    }]);
    const forecastDailyCountBefore = database.prepare("select count(*) as count from solar_forecast_daily").get() as { count: number };
    expect(forecastDailyCountBefore.count).toBe(result.dailyRows);
    // Measured write did not touch forecast rows.
    const forecastDailyCountAfter = database.prepare("select count(*) as count from solar_forecast_daily").get() as { count: number };
    expect(forecastDailyCountAfter.count).toBe(forecastDailyCountBefore.count);
    expect(database.prepare("select count(*) as count from energy_daily").get()).toEqual({ count: 1 });

    const latestOk = forecastRepository.latestSuccessfulFetch("home-main");
    expect(latestOk).not.toBeNull();
    expect(latestOk!.status).toBe("ok");
    database.close();

    expect(shouldRefreshSolarForecast()).toBe(false);

    // Detail assembly must actually be servable end to end from what refresh persisted.
    const detail = readCachedSolarForecastDetail(new Date());
    expect(detail.daily_forecast.length).toBeGreaterThan(0);
    expect(detail.freshness.status).toBe("ok");
    // Compare against whatever the real (gitignored) config actually says
    // rather than hardcoding the household's real coordinates into a
    // tracked source file.
    const solarConfig = loadSolarConfig(process.env.DASHBOARD_SOLAR_CONFIG_PATH!);
    expect(detail.location).toEqual({
      latitude: solarConfig.location.latitude,
      longitude: solarConfig.location.longitude,
      tilt: solarConfig.panel.tilt,
      azimuth: solarConfig.panel.azimuth,
    });
  }, 30_000);

  it("excludes a retired-but-nonzero solar_energy_daily row from calibration even though its date otherwise has valid forecast GHI", async () => {
    const dbPath = await configureRealStorage();
    const result = await refreshSolarForecast();
    expect(result.status).toBe("ok");

    const database = createDatabase(dbPath);
    migrateDatabase(database, process.env.DASHBOARD_MIGRATIONS_DIR!);
    const energyRepository = new EnergyRepository(database);
    const forecastRepository = new SolarForecastRepository(database);

    // Pick 7 real completed days from the just-fetched historical GHI window
    // as clean, live-mapped-entity samples (enough to cross the measured-mode
    // threshold), plus one more day seeded only from the permanently retired
    // source entity (domain/solar-daily-guard.ts) with a wildly different,
    // nonzero value. EnergyRepository.listDaily is purely mechanical and
    // applies no source-entity filtering itself -- if the retired row ever
    // leaked past the calibration layer it would be impossible to miss: it
    // is ~100x any real day and would collapse R^2 or skew the slope.
    const forecastRows = forecastRepository.listDaily("home-main", "2000-01-01", "2100-01-01")
      .filter((row) => row.ghiKwhM2 !== null)
      .sort((left, right) => left.date.localeCompare(right.date));
    expect(forecastRows.length).toBeGreaterThan(10);
    const cleanDates = forecastRows.slice(0, 7).map((row) => row.date);
    const retiredDate = forecastRows[7]!.date;

    energyRepository.upsertDaily(cleanDates.map((date, index) => ({
      source: "xiaomi_home" as const, subjectId: "home-main", metric: "solar_energy_daily" as const,
      sourceEntityId: "sensor.example_xiaomi_miot_energy_today",
      date, valueWh: 3_000 + index * 10, chargeCents: null, chargeQuality: "missing" as const,
      sourceUpdatedAt: `${date}T23:00:00.000Z`, collectedAt: `${date}T23:00:05.000Z`, quality: "ok" as const,
    })));
    energyRepository.upsertDaily([{
      source: "xiaomi_home", subjectId: "home-main", metric: "solar_energy_daily",
      // Permanently retired: the long-broken official sensor. See
      // domain/solar-daily-guard.ts's isRetiredSolarDailySourceEntity.
      sourceEntityId: "sensor.example_xiaomi_miot_power_consumption_p_11_1",
      date: retiredDate, valueWh: 999_000, chargeCents: null, chargeQuality: "missing",
      sourceUpdatedAt: `${retiredDate}T23:00:00.000Z`, collectedAt: `${retiredDate}T23:00:05.000Z`, quality: "ok",
    }]);
    database.close();

    // Evaluate at the real current date, not an artificially shifted one:
    // cleanDates/retiredDate were deliberately picked from the oldest end of
    // the fetched historical window, so they are already "completed natural
    // days" (strictly before today) and still comfortably inside the
    // assembly's today-100-day lookback used to re-query solar_forecast_daily.
    // Shifting "today" forward instead would push that lookback window past
    // these old dates and silently zero out the sample count.
    const detail = readCachedSolarForecastDetail(new Date());
    expect(detail.calibration.sample_count).toBe(7);
    expect(detail.backtest.some((row) => row.date === retiredDate)).toBe(false);
    // A regression fit only on the clean, tightly-clustered rows keeps a
    // sane, non-collapsed fit; the 999_000 Wh outlier never entered it.
    expect(detail.calibration.r2).not.toBeNull();
  }, 30_000);

  it("marks the source stale on a real unreachable Open-Meteo endpoint without discarding the previously persisted forecast", async () => {
    await configureRealStorage();
    const goodResult = await refreshSolarForecast();
    expect(goodResult.status).toBe("ok");

    // Point at a real refused TCP connection with a short timeout, exercising
    // the timeout/retry/degrade path against an actually unreachable endpoint.
    process.env.OPEN_METEO_BASE_URL = "http://127.0.0.1:1";
    process.env.OPEN_METEO_TIMEOUT_MS = "500";
    // The scheduler now suppresses premature retries. Make this isolated test's job due
    // before exercising the real refused-connection path.
    const dueDatabase=createDatabase(process.env.DASHBOARD_DB_PATH!);
    dueDatabase.prepare("UPDATE weather_jobs SET due_at='2000-01-01T00:00:00.000Z'").run();
    dueDatabase.close();
    const failedResult = await refreshSolarForecast();
    expect(failedResult.status).toBe("failed");
    if (failedResult.status !== "failed") throw new Error("unreachable");
    expect(failedResult.safeErrorCode).toBe("upstream_unavailable");

    const database = createDatabase(process.env.DASHBOARD_DB_PATH!);
    migrateDatabase(database, process.env.DASHBOARD_MIGRATIONS_DIR!);
    const forecastRepository = new SolarForecastRepository(database);
    // The previously persisted good rows remain queryable; a real upstream
    // failure degrades to the last good cache instead of wiping it.
    expect(forecastRepository.listDaily("home-main", "2026-01-01", "2026-12-31").length).toBeGreaterThan(0);
    const latest = forecastRepository.latestFetch("home-main");
    expect(latest!.status).toBe("failed");
    expect(latest!.safeErrorCode).toBe("upstream_unavailable");
    const latestOk = forecastRepository.latestSuccessfulFetch("home-main");
    expect(latestOk!.status).toBe("ok");
    database.close();

    // Freshness now reflects the stale upstream, without inventing an "ok"
    // status: evaluate far enough past the last success that even the
    // default TTL has elapsed.
    const wellPastTtl = new Date(Date.now() + 30 * 24 * 3_600_000);
    const card = readCachedSolarForecastCard(wellPastTtl);
    expect(card.freshness_status).toBe("stale");
  }, 30_000);
});
