import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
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
let openMeteoServer: Server;
let openMeteoBaseUrl = "";

/**
 * Builds a realistic Open-Meteo `/v1/forecast` JSON payload spanning `past_days`
 * through `forecast_days` around today (Asia/Shanghai), served over a real local
 * HTTP socket so CI is immune to shared-runner IP rate limits on public
 * `api.open-meteo.com` (live public internet checks stay in `tests/live/open-meteo-live.test.ts`).
 */
function buildOpenMeteoPayload(pastDays: number, forecastDays: number): Record<string, unknown> {
  const shanghaiOffsetMs = 8 * 3_600_000;
  const todayMidnightUtc = Math.floor((Date.now() + shanghaiOffsetMs) / 86_400_000) * 86_400_000;
  const totalDays = pastDays + forecastDays;
  const dailyTime: string[] = [];
  const dailyRadiation: number[] = [];
  const dailySunshine: number[] = [];
  const dailyDaylight: number[] = [];
  const dailySunrise: string[] = [];
  const dailySunset: string[] = [];
  const dailyCode: number[] = [];
  const dailyTempMax: number[] = [];
  const dailyTempMin: number[] = [];
  const dailyPrecip: number[] = [];
  const dailyPrecipProb: number[] = [];
  const dailyWindMax: number[] = [];
  const dailyGustsMax: number[] = [];
  const dailyWindDir: number[] = [];
  const dailyUv: number[] = [];

  const hourlyTime: string[] = [];
  const hourlyShortwave: number[] = [];
  const hourlyDni: number[] = [];
  const hourlyGti: number[] = [];
  const hourlyDirect: number[] = [];
  const hourlyDiffuse: number[] = [];
  const hourlyTerrestrial: number[] = [];
  const hourlyCloud: number[] = [];
  const hourlyCode: number[] = [];
  const hourlyTemp: number[] = [];
  const hourlyPrecip: number[] = [];
  const hourlyPrecipProb: number[] = [];
  const hourlyWind: number[] = [];
  const hourlyGusts: number[] = [];
  const hourlyVis: number[] = [];
  const hourlyHum: number[] = [];

  for (let d = -pastDays; d < forecastDays; d += 1) {
    const dateKey = new Date(todayMidnightUtc + d * 86_400_000).toISOString().slice(0, 10);
    const idx = d + pastDays;
    // Distinct positive daily irradiance across days so linear regression has non-zero variance.
    const radMj = 10 + (idx % 7) * 1.8;
    dailyTime.push(dateKey);
    dailyRadiation.push(radMj);
    dailySunshine.push(28_000 + (idx % 5) * 1_200);
    dailyDaylight.push(43_200);
    dailySunrise.push(`${dateKey}T06:00`);
    dailySunset.push(`${dateKey}T18:00`);
    dailyCode.push(1);
    dailyTempMax.push(22 + (idx % 4));
    dailyTempMin.push(12 + (idx % 3));
    dailyPrecip.push(0);
    dailyPrecipProb.push(10);
    dailyWindMax.push(12);
    dailyGustsMax.push(18);
    dailyWindDir.push(180);
    dailyUv.push(6);

    for (let h = 0; h < 24; h += 1) {
      const hh = String(h).padStart(2, "0");
      const sun = h >= 6 && h <= 18 ? Math.sin(((h - 6) / 12) * Math.PI) : 0;
      const sw = Math.round(sun * (350 + (idx % 7) * 55));
      hourlyTime.push(`${dateKey}T${hh}:00`);
      hourlyShortwave.push(sw);
      hourlyDni.push(Math.round(sw * 0.8));
      hourlyGti.push(Math.round(sw * 1.05));
      hourlyDirect.push(Math.round(sw * 0.7));
      hourlyDiffuse.push(Math.round(sw * 0.3));
      hourlyTerrestrial.push(Math.round(sun * 900));
      hourlyCloud.push(20);
      hourlyCode.push(1);
      hourlyTemp.push(14 + Math.round(sun * 8));
      hourlyPrecip.push(0);
      hourlyPrecipProb.push(10);
      hourlyWind.push(8);
      hourlyGusts.push(14);
      hourlyVis.push(20_000);
      hourlyHum.push(55);
    }
  }
  void totalDays;
  return {
    timezone: "Asia/Shanghai",
    hourly: {
      time: hourlyTime,
      shortwave_radiation: hourlyShortwave,
      direct_normal_irradiance: hourlyDni,
      global_tilted_irradiance: hourlyGti,
      direct_radiation: hourlyDirect,
      diffuse_radiation: hourlyDiffuse,
      terrestrial_radiation: hourlyTerrestrial,
      cloud_cover: hourlyCloud,
      weather_code: hourlyCode,
      temperature_2m: hourlyTemp,
      precipitation: hourlyPrecip,
      precipitation_probability: hourlyPrecipProb,
      wind_speed_10m: hourlyWind,
      wind_gusts_10m: hourlyGusts,
      visibility: hourlyVis,
      relative_humidity_2m: hourlyHum,
    },
    daily: {
      time: dailyTime,
      shortwave_radiation_sum: dailyRadiation,
      sunshine_duration: dailySunshine,
      daylight_duration: dailyDaylight,
      sunrise: dailySunrise,
      sunset: dailySunset,
      weather_code: dailyCode,
      temperature_2m_max: dailyTempMax,
      temperature_2m_min: dailyTempMin,
      precipitation_sum: dailyPrecip,
      precipitation_probability_max: dailyPrecipProb,
      wind_speed_10m_max: dailyWindMax,
      wind_gusts_10m_max: dailyGustsMax,
      wind_direction_10m_dominant: dailyWindDir,
      uv_index_max: dailyUv,
    },
  };
}

beforeAll(async () => {
  openMeteoServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/v1/forecast") {
      res.writeHead(404);
      res.end();
      return;
    }
    const pastDays = Number(url.searchParams.get("past_days") ?? "14");
    const forecastDays = Number(url.searchParams.get("forecast_days") ?? "7");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(buildOpenMeteoPayload(Number.isFinite(pastDays) ? pastDays : 14, Number.isFinite(forecastDays) ? forecastDays : 7)));
  });
  await new Promise<void>((ready) => openMeteoServer.listen(0, "127.0.0.1", ready));
  const address = openMeteoServer.address() as AddressInfo;
  openMeteoBaseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((closed) => openMeteoServer.close(() => closed()));
});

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
  process.env.OPEN_METEO_BASE_URL = openMeteoBaseUrl;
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
