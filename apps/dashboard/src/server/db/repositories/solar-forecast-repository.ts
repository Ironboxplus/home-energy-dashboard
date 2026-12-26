import "server-only";

import type { SqliteDatabase } from "@/server/db/connection";

export type SolarForecastHourlyRow = {
  subjectId: string;
  hourLocal: string;
  date: string;
  ghi: number | null;
  dni: number | null;
  gti: number | null;
  directRadiation: number | null;
  diffuseRadiation: number | null;
  terrestrialRadiation: number | null;
  cloudCover: number | null;
  // PLAN_UI_FIX_3 §9: real weather, not just irradiance (migration 0009).
  // Every one of these is nullable — a partial upstream response must read
  // as "no reading", never a fabricated 0.
  weatherCode: number | null;
  temperatureC: number | null;
  precipitationMm: number | null;
  precipitationProbabilityPct: number | null;
  windSpeedKmh: number | null;
  windGustsKmh: number | null;
  visibilityM: number | null;
  relativeHumidityPct: number | null;
  fetchedAt: string;
};

export type SolarForecastDailyRow = {
  subjectId: string;
  date: string;
  ghiKwhM2: number | null;
  hoursCounted: number;
  cloudCoverAvg: number | null;
  radiationSumMj: number | null;
  sunshineDurationS: number | null;
  daylightDurationS: number | null;
  sunrise: string | null;
  sunset: string | null;
  weatherCode: number | null;
  temperatureMaxC: number | null;
  temperatureMinC: number | null;
  precipitationSumMm: number | null;
  precipitationProbabilityMaxPct: number | null;
  windSpeedMaxKmh: number | null;
  windGustsMaxKmh: number | null;
  windDirectionDominantDeg: number | null;
  uvIndexMax: number | null;
  fetchedAt: string;
};

export type SolarForecastFetchLogEntry = {
  subjectId: string;
  fetchedAt: string;
  status: "ok" | "failed";
  safeErrorCode: string | null;
};

type HourlyDbRow = {
  subject_id: string;
  hour_local: string;
  date: string;
  ghi: number | null;
  dni: number | null;
  gti: number | null;
  direct_radiation: number | null;
  diffuse_radiation: number | null;
  terrestrial_radiation: number | null;
  cloud_cover: number | null;
  weather_code: number | null;
  temperature_c: number | null;
  precipitation_mm: number | null;
  precipitation_probability_pct: number | null;
  wind_speed_kmh: number | null;
  wind_gusts_kmh: number | null;
  visibility_m: number | null;
  relative_humidity_pct: number | null;
  fetched_at: string;
};

type DailyDbRow = {
  subject_id: string;
  date: string;
  ghi_kwh_m2: number | null;
  hours_counted: number;
  cloud_cover_avg: number | null;
  radiation_sum_mj: number | null;
  sunshine_duration_s: number | null;
  daylight_duration_s: number | null;
  sunrise: string | null;
  sunset: string | null;
  weather_code: number | null;
  temperature_max_c: number | null;
  temperature_min_c: number | null;
  precipitation_sum_mm: number | null;
  precipitation_probability_max_pct: number | null;
  wind_speed_max_kmh: number | null;
  wind_gusts_max_kmh: number | null;
  wind_direction_dominant_deg: number | null;
  uv_index_max: number | null;
  fetched_at: string;
};

export class SolarForecastRepository {
  readonly #upsertHourlyStatement;
  readonly #upsertDailyStatement;
  readonly #insertFetchLogStatement;

  constructor(private readonly database: SqliteDatabase) {
    this.#upsertHourlyStatement = database.prepare(`
      INSERT INTO solar_forecast_hourly (
        subject_id, hour_local, date, ghi, dni, gti, direct_radiation, diffuse_radiation, terrestrial_radiation, cloud_cover,
        weather_code, temperature_c, precipitation_mm, precipitation_probability_pct, wind_speed_kmh, wind_gusts_kmh, visibility_m, relative_humidity_pct,
        fetched_at
      ) VALUES (
        @subject_id, @hour_local, @date, @ghi, @dni, @gti, @direct_radiation, @diffuse_radiation, @terrestrial_radiation, @cloud_cover,
        @weather_code, @temperature_c, @precipitation_mm, @precipitation_probability_pct, @wind_speed_kmh, @wind_gusts_kmh, @visibility_m, @relative_humidity_pct,
        @fetched_at
      ) ON CONFLICT(subject_id, hour_local) DO UPDATE SET
        date = excluded.date,
        ghi = excluded.ghi,
        dni = excluded.dni,
        gti = excluded.gti,
        direct_radiation = excluded.direct_radiation,
        diffuse_radiation = excluded.diffuse_radiation,
        terrestrial_radiation = excluded.terrestrial_radiation,
        cloud_cover = excluded.cloud_cover,
        weather_code = excluded.weather_code,
        temperature_c = excluded.temperature_c,
        precipitation_mm = excluded.precipitation_mm,
        precipitation_probability_pct = excluded.precipitation_probability_pct,
        wind_speed_kmh = excluded.wind_speed_kmh,
        wind_gusts_kmh = excluded.wind_gusts_kmh,
        visibility_m = excluded.visibility_m,
        relative_humidity_pct = excluded.relative_humidity_pct,
        fetched_at = excluded.fetched_at
    `);
    this.#upsertDailyStatement = database.prepare(`
      INSERT INTO solar_forecast_daily (
        subject_id, date, ghi_kwh_m2, hours_counted, cloud_cover_avg, radiation_sum_mj, sunshine_duration_s, daylight_duration_s, sunrise, sunset,
        weather_code, temperature_max_c, temperature_min_c, precipitation_sum_mm, precipitation_probability_max_pct, wind_speed_max_kmh, wind_gusts_max_kmh, wind_direction_dominant_deg, uv_index_max,
        fetched_at
      ) VALUES (
        @subject_id, @date, @ghi_kwh_m2, @hours_counted, @cloud_cover_avg, @radiation_sum_mj, @sunshine_duration_s, @daylight_duration_s, @sunrise, @sunset,
        @weather_code, @temperature_max_c, @temperature_min_c, @precipitation_sum_mm, @precipitation_probability_max_pct, @wind_speed_max_kmh, @wind_gusts_max_kmh, @wind_direction_dominant_deg, @uv_index_max,
        @fetched_at
      ) ON CONFLICT(subject_id, date) DO UPDATE SET
        ghi_kwh_m2 = excluded.ghi_kwh_m2,
        hours_counted = excluded.hours_counted,
        cloud_cover_avg = excluded.cloud_cover_avg,
        radiation_sum_mj = excluded.radiation_sum_mj,
        sunshine_duration_s = excluded.sunshine_duration_s,
        daylight_duration_s = excluded.daylight_duration_s,
        sunrise = excluded.sunrise,
        sunset = excluded.sunset,
        weather_code = excluded.weather_code,
        temperature_max_c = excluded.temperature_max_c,
        temperature_min_c = excluded.temperature_min_c,
        precipitation_sum_mm = excluded.precipitation_sum_mm,
        precipitation_probability_max_pct = excluded.precipitation_probability_max_pct,
        wind_speed_max_kmh = excluded.wind_speed_max_kmh,
        wind_gusts_max_kmh = excluded.wind_gusts_max_kmh,
        wind_direction_dominant_deg = excluded.wind_direction_dominant_deg,
        uv_index_max = excluded.uv_index_max,
        fetched_at = excluded.fetched_at
    `);
    this.#insertFetchLogStatement = database.prepare(`
      INSERT INTO solar_forecast_fetch_log (subject_id, fetched_at, status, safe_error_code)
      VALUES (@subject_id, @fetched_at, @status, @safe_error_code)
    `);
  }

  replaceHourly(rows: SolarForecastHourlyRow[]): void {
    const upsert = this.database.transaction((items: SolarForecastHourlyRow[]) => {
      for (const row of items) {
        this.#upsertHourlyStatement.run({
          subject_id: row.subjectId,
          hour_local: row.hourLocal,
          date: row.date,
          ghi: row.ghi,
          dni: row.dni,
          gti: row.gti,
          direct_radiation: row.directRadiation,
          diffuse_radiation: row.diffuseRadiation,
          terrestrial_radiation: row.terrestrialRadiation,
          cloud_cover: row.cloudCover,
          weather_code: row.weatherCode,
          temperature_c: row.temperatureC,
          precipitation_mm: row.precipitationMm,
          precipitation_probability_pct: row.precipitationProbabilityPct,
          wind_speed_kmh: row.windSpeedKmh,
          wind_gusts_kmh: row.windGustsKmh,
          visibility_m: row.visibilityM,
          relative_humidity_pct: row.relativeHumidityPct,
          fetched_at: row.fetchedAt,
        });
      }
    });
    upsert(rows);
  }

  replaceDaily(rows: SolarForecastDailyRow[]): void {
    const upsert = this.database.transaction((items: SolarForecastDailyRow[]) => {
      for (const row of items) {
        this.#upsertDailyStatement.run({
          subject_id: row.subjectId,
          date: row.date,
          ghi_kwh_m2: row.ghiKwhM2,
          hours_counted: row.hoursCounted,
          cloud_cover_avg: row.cloudCoverAvg,
          radiation_sum_mj: row.radiationSumMj,
          sunshine_duration_s: row.sunshineDurationS,
          daylight_duration_s: row.daylightDurationS,
          sunrise: row.sunrise,
          sunset: row.sunset,
          weather_code: row.weatherCode,
          temperature_max_c: row.temperatureMaxC,
          temperature_min_c: row.temperatureMinC,
          precipitation_sum_mm: row.precipitationSumMm,
          precipitation_probability_max_pct: row.precipitationProbabilityMaxPct,
          wind_speed_max_kmh: row.windSpeedMaxKmh,
          wind_gusts_max_kmh: row.windGustsMaxKmh,
          wind_direction_dominant_deg: row.windDirectionDominantDeg,
          uv_index_max: row.uvIndexMax,
          fetched_at: row.fetchedAt,
        });
      }
    });
    upsert(rows);
  }

  recordFetch(entry: SolarForecastFetchLogEntry): void {
    this.#insertFetchLogStatement.run({ subject_id: entry.subjectId, fetched_at: entry.fetchedAt, status: entry.status, safe_error_code: entry.safeErrorCode });
  }

  latestFetch(subjectId: string): SolarForecastFetchLogEntry | null {
    const row = this.database.prepare(`
      SELECT subject_id, fetched_at, status, safe_error_code FROM solar_forecast_fetch_log
      WHERE subject_id = ? ORDER BY fetched_at DESC LIMIT 1
    `).get(subjectId) as { subject_id: string; fetched_at: string; status: "ok" | "failed"; safe_error_code: string | null } | undefined;
    return row ? { subjectId: row.subject_id, fetchedAt: row.fetched_at, status: row.status, safeErrorCode: row.safe_error_code } : null;
  }

  latestSuccessfulFetch(subjectId: string): SolarForecastFetchLogEntry | null {
    const row = this.database.prepare(`
      SELECT subject_id, fetched_at, status, safe_error_code FROM solar_forecast_fetch_log
      WHERE subject_id = ? AND status = 'ok' ORDER BY fetched_at DESC LIMIT 1
    `).get(subjectId) as { subject_id: string; fetched_at: string; status: "ok" | "failed"; safe_error_code: string | null } | undefined;
    return row ? { subjectId: row.subject_id, fetchedAt: row.fetched_at, status: row.status, safeErrorCode: row.safe_error_code } : null;
  }

  listDaily(subjectId: string, fromDate: string, toDate: string): SolarForecastDailyRow[] {
    const rows = this.database.prepare(`
      SELECT subject_id, date, ghi_kwh_m2, hours_counted, cloud_cover_avg, radiation_sum_mj, sunshine_duration_s, daylight_duration_s, sunrise, sunset,
        weather_code, temperature_max_c, temperature_min_c, precipitation_sum_mm, precipitation_probability_max_pct, wind_speed_max_kmh, wind_gusts_max_kmh, wind_direction_dominant_deg, uv_index_max,
        fetched_at
      FROM solar_forecast_daily WHERE subject_id = ? AND date >= ? AND date <= ? ORDER BY date ASC
    `).all(subjectId, fromDate, toDate) as DailyDbRow[];
    return rows.map(mapDailyRow);
  }

  listHourlyForDate(subjectId: string, date: string): SolarForecastHourlyRow[] {
    const rows = this.database.prepare(`
      SELECT subject_id, hour_local, date, ghi, dni, gti, direct_radiation, diffuse_radiation, terrestrial_radiation, cloud_cover,
        weather_code, temperature_c, precipitation_mm, precipitation_probability_pct, wind_speed_kmh, wind_gusts_kmh, visibility_m, relative_humidity_pct,
        fetched_at
      FROM solar_forecast_hourly WHERE subject_id = ? AND date = ? ORDER BY hour_local ASC
    `).all(subjectId, date) as HourlyDbRow[];
    return rows.map(mapHourlyRow);
  }

  // PLAN_UI_FIX_3 §9.5: the day-weather dialog needs the full hourly
  // breakdown for whichever of the 16 forecast days a reader taps, not just
  // tomorrow. All of it is already cached from the one existing Open-Meteo
  // request (see refresh-solar-forecast.ts / §12) — this only ever reads
  // already-persisted rows, it does not trigger a new upstream fetch.
  listHourlyForDateRange(subjectId: string, fromDate: string, toDate: string): SolarForecastHourlyRow[] {
    const rows = this.database.prepare(`
      SELECT subject_id, hour_local, date, ghi, dni, gti, direct_radiation, diffuse_radiation, terrestrial_radiation, cloud_cover,
        weather_code, temperature_c, precipitation_mm, precipitation_probability_pct, wind_speed_kmh, wind_gusts_kmh, visibility_m, relative_humidity_pct,
        fetched_at
      FROM solar_forecast_hourly WHERE subject_id = ? AND date >= ? AND date <= ? ORDER BY hour_local ASC
    `).all(subjectId, fromDate, toDate) as HourlyDbRow[];
    return rows.map(mapHourlyRow);
  }
}

function mapDailyRow(row: DailyDbRow): SolarForecastDailyRow {
  return {
    subjectId: row.subject_id,
    date: row.date,
    ghiKwhM2: row.ghi_kwh_m2,
    hoursCounted: row.hours_counted,
    cloudCoverAvg: row.cloud_cover_avg,
    radiationSumMj: row.radiation_sum_mj,
    sunshineDurationS: row.sunshine_duration_s,
    daylightDurationS: row.daylight_duration_s,
    sunrise: row.sunrise,
    sunset: row.sunset,
    weatherCode: row.weather_code,
    temperatureMaxC: row.temperature_max_c,
    temperatureMinC: row.temperature_min_c,
    precipitationSumMm: row.precipitation_sum_mm,
    precipitationProbabilityMaxPct: row.precipitation_probability_max_pct,
    windSpeedMaxKmh: row.wind_speed_max_kmh,
    windGustsMaxKmh: row.wind_gusts_max_kmh,
    windDirectionDominantDeg: row.wind_direction_dominant_deg,
    uvIndexMax: row.uv_index_max,
    fetchedAt: row.fetched_at,
  };
}

function mapHourlyRow(row: HourlyDbRow): SolarForecastHourlyRow {
  return {
    subjectId: row.subject_id,
    hourLocal: row.hour_local,
    date: row.date,
    ghi: row.ghi,
    dni: row.dni,
    gti: row.gti,
    directRadiation: row.direct_radiation,
    diffuseRadiation: row.diffuse_radiation,
    terrestrialRadiation: row.terrestrial_radiation,
    cloudCover: row.cloud_cover,
    weatherCode: row.weather_code,
    temperatureC: row.temperature_c,
    precipitationMm: row.precipitation_mm,
    precipitationProbabilityPct: row.precipitation_probability_pct,
    windSpeedKmh: row.wind_speed_kmh,
    windGustsKmh: row.wind_gusts_kmh,
    visibilityM: row.visibility_m,
    relativeHumidityPct: row.relative_humidity_pct,
    fetchedAt: row.fetched_at,
  };
}
