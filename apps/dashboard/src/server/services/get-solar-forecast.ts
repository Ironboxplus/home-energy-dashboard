import "server-only";

import type { SolarForecastCard, SolarForecastDetail } from "@/contracts/solar-forecast";
import { shanghaiWallClockToInstant } from "@/domain/daylight";
import { freshnessFor } from "@/domain/freshness";
import { buildSolarForecastCard, buildSolarForecastDetail, type SolarForecastAssemblyInput } from "@/domain/presentation/solar-forecast-presentation";
import { addShanghaiDays, shanghaiDateForInstant } from "@/domain/time";
import { loadEntityMap } from "@/server/config/entity-map";
import { loadSolarConfig } from "@/server/config/solar-config";
import { createDatabase, type SqliteDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import { SolarForecastRepository } from "@/server/db/repositories/solar-forecast-repository";
import { getServerEnvironment, type ServerEnvironment } from "@/server/env";
import { WeatherRepository } from "@/server/db/repositories/weather-repository";
import { buildWeatherIntelligence } from "@/server/services/weather-intelligence";
import { loadWeatherConfig } from "@/server/config/weather-config";
import { physicalEnergy } from "@/domain/weather-intelligence";

// Exported so callers that already hold an open database connection (the
// main dashboard snapshot assembly) can embed the lean solar-forecast card
// without opening a second SQLite connection for the same request.
export function buildSolarForecastAssemblyInput(database: SqliteDatabase, environment: ServerEnvironment, now: Date): SolarForecastAssemblyInput {
  const solarConfig = loadSolarConfig(environment.DASHBOARD_SOLAR_CONFIG_PATH);
  const entityMap = loadEntityMap(environment.DASHBOARD_ENTITY_MAP_PATH);
  const forecastRepository = new SolarForecastRepository(database);
  const energyRepository = new EnergyRepository(database);
  const today = shanghaiDateForInstant(now);
  const tomorrow = addShanghaiDays(today, 1);
  // Keep the accumulated year available to model selection and seasonal coverage.
  const rangeStart = addShanghaiDays(today, -366);
  const rangeEnd = addShanghaiDays(today, 20);

  const forecastDaily = forecastRepository.listDaily(solarConfig.subject_id, rangeStart, rangeEnd).map((row) => ({
    date: row.date,
    ghiKwhM2: row.ghiKwhM2,
    cloudCoverAvg: row.cloudCoverAvg,
    radiationSumMj: row.radiationSumMj,
    sunshineDurationS: row.sunshineDurationS,
    daylightDurationS: row.daylightDurationS,
    sunrise: row.sunrise,
    sunset: row.sunset,
    weatherCode: row.weatherCode,
    temperatureMaxC: row.temperatureMaxC,
    temperatureMinC: row.temperatureMinC,
    precipitationSumMm: row.precipitationSumMm,
    precipitationProbabilityMaxPct: row.precipitationProbabilityMaxPct,
    windSpeedMaxKmh: row.windSpeedMaxKmh,
    windGustsMaxKmh: row.windGustsMaxKmh,
    windDirectionDominantDeg: row.windDirectionDominantDeg,
    uvIndexMax: row.uvIndexMax,
  }));

  const mapHourlyRow = (row: ReturnType<typeof forecastRepository.listHourlyForDate>[number]) => ({
    time: row.hourLocal,
    ghi: row.ghi,
    dni: row.dni,
    gti: row.gti,
    directRadiation: row.directRadiation,
    diffuseRadiation: row.diffuseRadiation,
    terrestrialRadiation: row.terrestrialRadiation,
    cloudCover: row.cloudCover,
    weatherCode: row.weatherCode,
    temperatureC: row.temperatureC,
    precipitationMm: row.precipitationMm,
    precipitationProbabilityPct: row.precipitationProbabilityPct,
    windSpeedKmh: row.windSpeedKmh,
    windGustsKmh: row.windGustsKmh,
    visibilityM: row.visibilityM,
    relativeHumidityPct: row.relativeHumidityPct,
  });

  const hourlyTomorrow = forecastRepository.listHourlyForDate(solarConfig.subject_id, tomorrow).map(mapHourlyRow);

  // PLAN_UI_FIX_3 §9.5/§12: the day-weather dialog needs the full hourly
  // breakdown for any of the 16 forecast days a reader might tap, not just
  // tomorrow -- sourced from the same already-cached rows this one
  // Open-Meteo fetch already persisted (see refresh-solar-forecast.ts), so
  // this is a second SQLite read, never a second upstream request. Scoped to
  // today..+15 to match the 16-day window buildSolarForecastDetail renders.
  const hourlyWindowEnd = addShanghaiDays(today, 15);
  const hourlyRowsByDate = new Map<string, ReturnType<typeof mapHourlyRow>[]>();
  for (const row of forecastRepository.listHourlyForDateRange(solarConfig.subject_id, today, hourlyWindowEnd)) {
    const mapped = mapHourlyRow(row);
    const bucket = hourlyRowsByDate.get(row.date) ?? [];
    bucket.push(mapped);
    hourlyRowsByDate.set(row.date, bucket);
  }
  const hourlyByDate = [...hourlyRowsByDate.entries()].map(([date, hours]) => ({ date, hours }));
  const system=loadWeatherConfig(environment.DASHBOARD_WEATHER_CONFIG_PATH).solar_system;
  const physicalDailyPredictions:Record<string,number>={};
  if(system) {
    const sums=new Map<string,{energy:number;hours:number}>();
    for(const group of hourlyByDate)for(const h of group.hours) {
      const value=physicalEnergy({time:h.time,temperature_c:h.temperatureC,gti_wm2:h.gti,ghi_wm2:h.ghi,rain_mm:null,rain_probability:null,wind_kmh:null,humidity_pct:null,visibility_m:null,cloud_pct:null},system);
      if(value===null)continue;
      const day=shanghaiDateForInstant(new Date(Date.parse(h.time+":00+08:00")-3_600_000));
      const bucket=sums.get(day)??{energy:0,hours:0};bucket.energy+=value;bucket.hours++;sums.set(day,bucket);
    }
    for(const [day,bucket] of sums)if(bucket.hours>=20)physicalDailyPredictions[day]=bucket.energy;
  }

  // Measured generation must come only from the real Xiaomi-sourced daily
  // rows, never from the forecast tables: this is the "forecast never
  // contaminates real statistics" boundary in code, not just in schema.
  // sourceEntityId is preserved (not dropped) so the domain layer's
  // computeCalibration can apply isRetiredSolarDailySourceEntity itself --
  // EnergyRepository.listDaily is purely mechanical and returns every row
  // including ones a past migration retired, so this service must not
  // silently assume the repository already filtered them.
  const measuredDaily = energyRepository.listDaily("xiaomi_home", entityMap.subject_id, "solar_energy_daily", 366).map((row) => ({
    date: row.date,
    valueWh: row.valueWh,
    quality: row.quality,
    sourceEntityId: row.sourceEntityId,
  }));

  const latestOk = forecastRepository.latestSuccessfulFetch(solarConfig.subject_id);
  const freshnessStatus = latestOk
    ? freshnessFor(latestOk.fetchedAt, "ok", environment.SOLAR_FORECAST_STALE_AFTER_SECONDS * 1_000, now)
    : "missing";

  return {
    weatherSubjectId: solarConfig.subject_id,
    energySubjectId: entityMap.subject_id,
    physicalDailyPredictions,
    today,
    generatedAt: now.toISOString(),
    forecastDaily,
    hourlyTomorrow,
    hourlyByDate,
    measuredDaily,
    freshness: { status: freshnessStatus, fetchedAt: latestOk?.fetchedAt ?? null },
    location: { latitude: solarConfig.location.latitude, longitude: solarConfig.location.longitude, tilt: solarConfig.panel.tilt, azimuth: solarConfig.panel.azimuth },
  };
}

export function readCachedSolarForecastCard(now: Date = new Date()): SolarForecastCard {
  const environment = getServerEnvironment();
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    return buildSolarForecastCard(buildSolarForecastAssemblyInput(database, environment, now));
  } finally {
    database.close();
  }
}

export function readCachedSolarForecastDetail(now: Date = new Date()): SolarForecastDetail {
  const environment = getServerEnvironment();
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    const input=buildSolarForecastAssemblyInput(database, environment, now);
    const detail=buildSolarForecastDetail(input);
    detail.intelligence=buildWeatherIntelligence(database,environment,input,now);
    detail.backtest=detail.intelligence.verification.solar_rows;
    return detail;
  } finally {
    database.close();
  }
}

// PLAN_UI_FIX_5 §4: the root layout's pre-paint theme script needs today's
// sunrise/sunset before hydration, converted to instants server-side so the
// browser only ever compares plain ISO strings -- the household's raw
// coordinates never leave solar-config.local.json.
//
// Deliberately a single try/catch around the whole body, unlike the
// dashboard snapshot's card assembly: this runs in the *root* layout, ahead
// of every route in the app, including ones with nothing to do with solar
// (/pair, /video, /offline). A missing solar config or an unreadable
// database has to degrade to "no signal" here, not take the whole app down.
//
// Cached in module scope, keyed by Shanghai calendar date: sunrise/sunset
// only change once a day, so without this every request to every route in
// the app -- not just the energy ones -- would open the database and run
// migrateDatabase again. Only a genuine success (both instants present) is
// cached; a miss (config/database error, or the day's forecast row simply
// hasn't landed yet) is never remembered, or a forecast fetched later the
// same day would stay invisible until the calendar date rolled over and the
// household would sit in the light-theme fallback for the rest of the day
// for no reason.
let dailyDaylightCache: { date: string; sunriseIso: string; sunsetIso: string } | null = null;

export function readTodayDaylightInstants(now: Date = new Date()): { sunriseIso: string | null; sunsetIso: string | null } {
  const today = shanghaiDateForInstant(now);
  if (dailyDaylightCache?.date === today) {
    return { sunriseIso: dailyDaylightCache.sunriseIso, sunsetIso: dailyDaylightCache.sunsetIso };
  }
  const result = ((): { sunriseIso: string | null; sunsetIso: string | null } => {
    try {
      const environment = getServerEnvironment();
      const solarConfig = loadSolarConfig(environment.DASHBOARD_SOLAR_CONFIG_PATH);
      const database = createDatabase(environment.DASHBOARD_DB_PATH);
      try {
        migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
        const row = new SolarForecastRepository(database).listDaily(solarConfig.subject_id, today, today)[0] ?? null;
        return {
          sunriseIso: row?.sunrise ? shanghaiWallClockToInstant(row.sunrise) : null,
          sunsetIso: row?.sunset ? shanghaiWallClockToInstant(row.sunset) : null,
        };
      } finally {
        database.close();
      }
    } catch {
      return { sunriseIso: null, sunsetIso: null };
    }
  })();
  if (result.sunriseIso && result.sunsetIso) {
    dailyDaylightCache = { date: today, sunriseIso: result.sunriseIso, sunsetIso: result.sunsetIso };
  }
  return result;
}

export function shouldRefreshSolarForecast(now: Date = new Date()): boolean {
  const environment = getServerEnvironment();
  const solarConfig = loadSolarConfig(environment.DASHBOARD_SOLAR_CONFIG_PATH);
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    const latestOk = new SolarForecastRepository(database).latestSuccessfulFetch(solarConfig.subject_id);
    const job=new WeatherRepository(database).jobs(solarConfig.subject_id).find(job=>job.job===`${solarConfig.subject_id}:best_match`);
    if(job && Date.parse(job.next_at)>now.getTime())return false;
    if(!new WeatherRepository(database).runs(solarConfig.subject_id,"best_match",1).length)return true;
    if (!latestOk) return true;
    const elapsedMs = now.getTime() - new Date(latestOk.fetchedAt).getTime();
    return elapsedMs > environment.SOLAR_FORECAST_REFRESH_INTERVAL_SECONDS * 1_000;
  } finally {
    database.close();
  }
}
