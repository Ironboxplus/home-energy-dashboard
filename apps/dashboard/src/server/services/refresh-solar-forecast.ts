import "server-only";

import { nowIso } from "@/domain/time";
import { aggregateHourlyGhiToDaily } from "@/domain/solar-forecast";
import { loadSolarConfig } from "@/server/config/solar-config";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { SolarForecastRepository, type SolarForecastDailyRow, type SolarForecastHourlyRow } from "@/server/db/repositories/solar-forecast-repository";
import { getServerEnvironment } from "@/server/env";
import { OpenMeteoClient, OpenMeteoUnavailableError } from "@/server/weather/open-meteo-client";
import { WeatherRepository } from "@/server/db/repositories/weather-repository";
import { buildSolarForecastAssemblyInput } from "@/server/services/get-solar-forecast";
import { buildSolarForecastDetail } from "@/domain/presentation/solar-forecast-presentation";
import type { WeatherRun } from "@/contracts/weather-intelligence";

export type SolarForecastRefreshResult =
  | { status: "skipped" }
  | { status: "ok"; fetchedAt: string; hourlyRows: number; dailyRows: number }
  | { status: "failed"; fetchedAt: string; safeErrorCode: "upstream_unavailable" | "invalid_measurement" };

// Single-flight, mirroring refresh-energy-data.ts: concurrent callers await
// the same in-flight fetch instead of hammering Open-Meteo.
let inFlightRefresh: Promise<SolarForecastRefreshResult> | null = null;

export function refreshSolarForecast(): Promise<SolarForecastRefreshResult> {
  if (!inFlightRefresh) {
    inFlightRefresh = executeRefresh().finally(() => { inFlightRefresh = null; });
  }
  return inFlightRefresh;
}

async function executeRefresh(): Promise<SolarForecastRefreshResult> {
  const environment = getServerEnvironment();
  const solarConfig = loadSolarConfig(environment.DASHBOARD_SOLAR_CONFIG_PATH);
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
  const repository = new SolarForecastRepository(database);
  let fetchedAt = nowIso();
  const archive=new WeatherRepository(database);
  const jobKey=solarConfig.subject_id+":best_match";
  const owner=archive.claim(jobKey,new Date(fetchedAt));
  if(!owner) {database.close();return {status:"skipped"};}
  try {
    const client = new OpenMeteoClient(environment.OPEN_METEO_BASE_URL, environment.OPEN_METEO_TIMEOUT_MS,()=>{
      if(!archive.reserveRequest(jobKey,new Date(),5000))throw new OpenMeteoUnavailableError("weather request budget exhausted");
    });
    const forecast = await client.getForecast({
      latitude: solarConfig.location.latitude,
      longitude: solarConfig.location.longitude,
      tilt: solarConfig.panel.tilt,
      azimuth: solarConfig.panel.azimuth,
    });
    fetchedAt=nowIso();

    const hourlyRows: SolarForecastHourlyRow[] = forecast.hourly.time.map((time, index) => ({
      subjectId: solarConfig.subject_id,
      hourLocal: time,
      date: time.slice(0, 10),
      ghi: forecast.hourly.ghi[index] ?? null,
      dni: forecast.hourly.dni[index] ?? null,
      gti: forecast.hourly.gti[index] ?? null,
      directRadiation: forecast.hourly.direct[index] ?? null,
      diffuseRadiation: forecast.hourly.diffuse[index] ?? null,
      terrestrialRadiation: forecast.hourly.terrestrial[index] ?? null,
      cloudCover: forecast.hourly.cloudCover[index] ?? null,
      // PLAN_UI_FIX_3 §9: same request, same response, no second Open-Meteo
      // call (see §12) — these just read the fields open-meteo-client.ts
      // already widened.
      weatherCode: forecast.hourly.weatherCode[index] ?? null,
      temperatureC: forecast.hourly.temperatureC[index] ?? null,
      precipitationMm: forecast.hourly.precipitationMm[index] ?? null,
      precipitationProbabilityPct: forecast.hourly.precipitationProbabilityPct[index] ?? null,
      windSpeedKmh: forecast.hourly.windSpeedKmh[index] ?? null,
      windGustsKmh: forecast.hourly.windGustsKmh[index] ?? null,
      visibilityM: forecast.hourly.visibilityM[index] ?? null,
      relativeHumidityPct: forecast.hourly.relativeHumidityPct[index] ?? null,
      fetchedAt,
    }));

    // The daily aggregate (ghi_kwh_m2, the >=20h/positive-sum guarded value
    // used for calibration and prediction) is derived and stored alongside
    // Open-Meteo's own daily.shortwave_radiation_sum (MJ/m^2, display-only).
    const dailyAggregate = aggregateHourlyGhiToDaily(
      forecast.hourly.time.map((time, index) => ({ time, ghi: forecast.hourly.ghi[index] ?? null, cloudCover: forecast.hourly.cloudCover[index] ?? null })),
    );
    const aggregateByDate = new Map(dailyAggregate.map((row) => [row.date, row]));
    const dailyRows: SolarForecastDailyRow[] = forecast.daily.time.map((date, index) => {
      const aggregate = aggregateByDate.get(date);
      return {
        subjectId: solarConfig.subject_id,
        date,
        ghiKwhM2: aggregate?.ghiKwhM2 ?? null,
        hoursCounted: aggregate?.hoursCounted ?? 0,
        cloudCoverAvg: aggregate?.cloudCoverAvg ?? null,
        radiationSumMj: forecast.daily.radiationSumMj[index] ?? null,
        sunshineDurationS: forecast.daily.sunshineDurationS[index] ?? null,
        daylightDurationS: forecast.daily.daylightDurationS[index] ?? null,
        sunrise: forecast.daily.sunrise[index] ?? null,
        sunset: forecast.daily.sunset[index] ?? null,
        weatherCode: forecast.daily.weatherCode[index] ?? null,
        temperatureMaxC: forecast.daily.temperatureMaxC[index] ?? null,
        temperatureMinC: forecast.daily.temperatureMinC[index] ?? null,
        precipitationSumMm: forecast.daily.precipitationSumMm[index] ?? null,
        precipitationProbabilityMaxPct: forecast.daily.precipitationProbabilityMaxPct[index] ?? null,
        windSpeedMaxKmh: forecast.daily.windSpeedMaxKmh[index] ?? null,
        windGustsMaxKmh: forecast.daily.windGustsMaxKmh[index] ?? null,
        windDirectionDominantDeg: forecast.daily.windDirectionDominantDeg[index] ?? null,
        uvIndexMax: forecast.daily.uvIndexMax[index] ?? null,
        fetchedAt,
      };
    });

    database.transaction(()=>{
      repository.replaceHourly(hourlyRows);
      repository.replaceDaily(dailyRows);
      const input=buildSolarForecastAssemblyInput(database,environment,new Date(fetchedAt));
      const detail=buildSolarForecastDetail(input);
      const run:WeatherRun={source:"open_meteo",model:"best_match",fetched_at:fetchedAt,initialized_at:null,
        solar_model:{name:Object.keys(input.physicalDailyPredictions??{}).length?"physical":detail.calibration.model??"linear",version:"2026-10-12",samples:detail.calibration.sample_count},
        solar_days:detail.daily_forecast.map(row=>({date:row.date,predicted_kwh:row.predicted_kwh===null?null:Number(row.predicted_kwh)})),
        hours:hourlyRows.filter(row=>row.date>=detail.daily_forecast[0]?.date).map(row=>({time:new Date(row.hourLocal+":00+08:00").toISOString(),temperature_c:row.temperatureC,rain_mm:row.precipitationMm,rain_probability:row.precipitationProbabilityPct,wind_kmh:row.windSpeedKmh,humidity_pct:row.relativeHumidityPct,visibility_m:row.visibilityM,cloud_pct:row.cloudCover,ghi_wm2:row.ghi,gti_wm2:row.gti}))};
      archive.saveRun(solarConfig.subject_id,run);
      repository.recordFetch({ subjectId: solarConfig.subject_id, fetchedAt, status: "ok", safeErrorCode: null });
      archive.finish(jobKey,owner,new Date(),environment.SOLAR_FORECAST_REFRESH_INTERVAL_SECONDS,true);
    })();
    return { status: "ok", fetchedAt, hourlyRows: hourlyRows.length, dailyRows: dailyRows.length };
  } catch (error) {
    // Degrade to the last good cache: no row already persisted is touched on
    // failure, only the fetch log records the miss so freshness can mark stale.
    const safeErrorCode = error instanceof OpenMeteoUnavailableError ? "upstream_unavailable" as const : "invalid_measurement" as const;
    repository.recordFetch({ subjectId: solarConfig.subject_id, fetchedAt, status: "failed", safeErrorCode });
    archive.finish(jobKey,owner,new Date(),environment.SOLAR_FORECAST_REFRESH_INTERVAL_SECONDS,false);
    return { status: "failed", fetchedAt, safeErrorCode };
  } finally {
    database.close();
  }
}
