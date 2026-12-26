import "server-only";
import {
  weatherIntelligenceSchema,
  type WeatherIntelligence,
  type WeatherRun,
  type WeatherEvent,
} from "@/contracts/weather-intelligence";
import {
  consensus,
  HOUR_MS,
  mean,
  revisions,
  solarHours,
} from "@/domain/weather-intelligence";
import { shanghaiDateForInstant } from "@/domain/time";
import { isRetiredSolarDailySourceEntity } from "@/domain/solar-daily-guard";
import { loadWeatherConfig } from "@/server/config/weather-config";
import type { ServerEnvironment } from "@/server/env";
import type { SqliteDatabase } from "@/server/db/connection";
import { WeatherRepository } from "@/server/db/repositories/weather-repository";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import type { SolarForecastAssemblyInput } from "@/domain/presentation/solar-forecast-presentation";
import { fetchAir, fetchNowcast } from "@/server/weather/intelligence-client";

export function buildWeatherIntelligence(
  database: SqliteDatabase,
  environment: ServerEnvironment,
  input: SolarForecastAssemblyInput,
  now: Date,
  deviceKey?: string,
): WeatherIntelligence {
  const config = loadWeatherConfig(environment.DASHBOARD_WEATHER_CONFIG_PATH);
  const repository = new WeatherRepository(database),
    energy = new EnergyRepository(database);
  const subject = input.weatherSubjectId ?? "home-main";
  const baseline = repository.runs(subject, "best_match", 2);
  const scores = repository.temperatureScores(subject, now);
  const models = config.models
    .map((model) => repository.runs(subject, model, 1)[0])
    .filter((run): run is WeatherRun => Boolean(run));
  const sourceStatus = (at: string | null, ttl: number) =>
    at
      ? now.getTime() - Date.parse(at) <= ttl
        ? ("ok" as const)
        : ("stale" as const)
      : ("missing" as const);
  const jobs = repository.jobs(subject);
  const sources: WeatherIntelligence["sources"] = [
    "best_match",
    ...config.models,
  ].map((model) => {
    const run =
      model === "best_match"
        ? baseline[0]
        : models.find((r) => r.model === model);
    return {
      name: "Open-Meteo",
      model,
      status: sourceStatus(run?.fetched_at ?? null, 6 * HOUR_MS),
      fetched_at: run?.fetched_at ?? null,
      error:
        jobs.find((j) => j.job === `${subject}:${model}`)?.last_error ?? null,
    };
  });
  const measured = new Map(
    input.measuredDaily
      .filter(
        (r) =>
          r.quality === "ok" &&
          r.date < input.today &&
          !isRetiredSolarDailySourceEntity(r.sourceEntityId),
      )
      .map((r) => [r.date, r.valueWh / 1000]),
  );
  const saved = repository.savedSolarRows(subject, input.today, measured);
  const solarMae = mean(
    saved.map((row) => Math.abs(row.predicted - row.actual)),
  );
  if (saved.length)
    scores.push({
      model: "best_match",
      lead_hours: -1,
      samples: saved.length,
      temperature_mae_c: null,
      solar_mae_kwh: solarMae,
    });
  const freshBaseline =
    baseline[0] && sourceStatus(baseline[0].fetched_at, 6 * HOUR_MS) === "ok"
      ? baseline[0]
      : null;
  const predicted = new Map(
    freshBaseline?.solar_days.flatMap((row) =>
      row.predicted_kwh === null
        ? []
        : [[row.date, row.predicted_kwh] as [string, number]],
    ) ?? [],
  );
  const solar = solarHours(
    freshBaseline,
    config.solar_system ?? null,
    predicted,
  );
  const dayTotals = new Map<string, number>();
  for (const hour of solar) {
    const day = shanghaiDateForInstant(new Date(hour.time));
    dayTotals.set(day, (dayTotals.get(day) ?? 0) + (hour.energy_kwh ?? 0));
  }
  for (const hour of solar) {
    const total =
      dayTotals.get(shanghaiDateForInstant(new Date(hour.time))) ?? 0;
    if (
      hour.energy_kwh !== null &&
      solarMae !== null &&
      saved.length >= 7 &&
      total > 0
    ) {
      const error = (solarMae * hour.energy_kwh) / total;
      hour.low_kwh = Math.max(0, hour.energy_kwh - error);
      hour.high_kwh = hour.energy_kwh + error;
    }
  }
  const todayHours = solar.filter(
    (h) => shanghaiDateForInstant(new Date(h.time)) === input.today,
  );
  const remaining =
    todayHours.length === 24 && todayHours.every((h) => h.energy_kwh !== null)
      ? todayHours.reduce(
          (sum, h) =>
            sum +
            h.energy_kwh! *
              Math.max(
                0,
                Math.min(
                  1,
                  (Date.parse(h.time) + HOUR_MS - now.getTime()) / HOUR_MS,
                ),
              ),
          0,
        )
      : null;
  const todayMeasured = energy.getLatest(
    "xiaomi_home",
    input.energySubjectId ?? subject,
    "solar_energy_today",
  );
  const measuredFresh =
    todayMeasured?.quality === "ok" &&
    now.getTime() - Date.parse(todayMeasured.sourceUpdatedAt) <=
      environment.XIAOMI_TTL_SECONDS * 1000;
  const nowcastCache = repository.cache<
    Awaited<ReturnType<typeof fetchNowcast>>
  >(subject + ":nowcast");
  const nowcast: WeatherIntelligence["nowcast"] = nowcastCache
    ? {
        status: sourceStatus(nowcastCache.value.updated_at, 30 * 60_000),
        fetched_at: nowcastCache.fetched_at,
        summary: nowcastCache.value.summary,
        points: nowcastCache.value.points.filter(
          (p) => Date.parse(p.time) + 5 * 60_000 > now.getTime(),
        ),
        attribution: nowcastCache.value.attribution,
      }
    : {
        status: config.qweather ? "missing" : "unconfigured",
        fetched_at: null,
        summary: null,
        points: [],
        attribution: [],
      };
  const air = repository.cache<Awaited<ReturnType<typeof fetchAir>>>(
    subject + ":air",
  );
  const airStatus = sourceStatus(air?.fetched_at ?? null, 3 * HOUR_MS);
  const airHour = air?.value.hours.find(
    (h) =>
      Date.parse(h.time) <= now.getTime() &&
      Date.parse(h.time) + HOUR_MS > now.getTime(),
  );
  const warningsJob = jobs.find(
    (j) => j.job === `${subject}:qweather:warnings`,
  );
  sources.push(
    {
      name: "和风天气",
      model: "分钟降雨",
      status: nowcast.status,
      fetched_at: nowcast.fetched_at,
      error:
        jobs.find((j) => j.job === `${subject}:qweather:nowcast`)?.last_error ??
        null,
    },
    {
      name: "和风天气",
      model: "官方预警",
      status: config.qweather
        ? sourceStatus(warningsJob?.last_ok_at ?? null, HOUR_MS)
        : "unconfigured",
      fetched_at: warningsJob?.last_ok_at ?? null,
      error: warningsJob?.last_error ?? null,
    },
  );
  const solarState = repository.cache<{
    since: string | null;
    status: "normal" | "low" | "unknown";
  }>(subject + ":solar_deviation");
  const round = (value: number) => String(Math.round(value * 100) / 100);
  const freshModels = models.filter(
    (r) => sourceStatus(r.fetched_at, 6 * HOUR_MS) === "ok",
  );
  const result: WeatherIntelligence = {
    sources,
    hours: consensus(
      freshModels.length ? freshModels : freshBaseline ? [freshBaseline] : [],
      now,
      scores,
    ),
    revisions: revisions(freshBaseline, baseline[1] ?? null).filter(
      (r) => r.time >= now.toISOString(),
    ),
    verification: {
      basis: "saved_forecast",
      scores,
      rain_scores: repository.rainScores(subject, now),
      solar_rows: saved.map((row) => ({
        date: row.date,
        predicted_kwh: round(row.predicted),
        measured_kwh: round(row.actual),
        error_kwh: round(row.predicted - row.actual),
        error_pct:
          row.actual > 0
            ? round((100 * (row.predicted - row.actual)) / row.actual)
            : null,
      })),
    },
    nowcast,
    air_quality: {
      status: airStatus,
      fetched_at: air?.fetched_at ?? null,
      aqi: airStatus === "ok" ? (airHour?.aqi ?? null) : null,
      pm25: airStatus === "ok" ? (airHour?.pm25 ?? null) : null,
      attribution: "CAMS / Open-Meteo（模型估计，US AQI）",
    },
    solar: {
      method: config.solar_system
        ? "physical"
        : predicted.size
          ? "calibrated"
          : "unavailable",
      remaining_today_kwh: remaining,
      today_total_kwh:
        remaining !== null && measuredFresh
          ? todayMeasured!.valueInteger / 1000 + remaining
          : null,
      hours: solar
        .filter((h) => Date.parse(h.time) + HOUR_MS > now.getTime())
        .slice(0, 72),
      deviation:
        solarState &&
        now.getTime() - Date.parse(solarState.fetched_at) < 5 * 60_000
          ? solarState.value.status
          : "unknown",
    },
    events: repository.events(subject, now, deviceKey),
    scheduler: jobs.map((job) => ({
      job: job.job,
      next_at: job.next_at,
      last_ok_at: job.last_ok_at,
      failures: job.failures,
      requests_month: job.requests_month,
    })),
  };
  return weatherIntelligenceSchema.parse(result);
}

export function updateWeatherEvents(
  database: SqliteDatabase,
  environment: ServerEnvironment,
  input: SolarForecastAssemblyInput,
  now: Date,
): void {
  const subject = input.weatherSubjectId ?? "home-main",
    repository = new WeatherRepository(database);
  const intelligence = buildWeatherIntelligence(
    database,
    environment,
    input,
    now,
  );
  const save = (
    id: string,
    kind: WeatherEvent["kind"],
    title: string,
    detail: string,
    until: Date,
    severity: WeatherEvent["severity"] = "info",
  ) =>
    repository.saveEvent(subject, {
      id: subject + ":" + id,
      kind,
      title,
      detail,
      expires_at: until.toISOString(),
      updated_at: now.toISOString(),
      severity,
      sender: null,
      effective_at: null,
      attribution: [],
    });
  const rain =
    intelligence.nowcast.status === "ok"
      ? intelligence.nowcast.points.find((p) => p.precip_mm > 0)
      : null;
  if (rain)
    save(
      "rain:" + input.today,
      "rain",
      `预计${new Date(rain.time).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hour12: false })}有降水`,
      intelligence.nowcast.summary ?? "请留意雨势",
      new Date(
        Math.min(
          now.getTime() + 30 * 60_000,
          Date.parse(rain.time) + 2 * HOUR_MS,
        ),
      ),
    );
  else repository.expireEvent(subject + ":rain:" + input.today, now);
  const revision = intelligence.revisions[0];
  if (revision)
    save(
      "revision:" + revision.time,
      "forecast_change",
      "天气预报有明显变化",
      [
        revision.temperature_delta_c !== null
          ? `温度变化 ${revision.temperature_delta_c.toFixed(1)}°`
          : "",
        revision.rain_probability_delta !== null
          ? `降雨概率变化 ${Math.round(revision.rain_probability_delta)} 个百分点`
          : "",
      ]
        .filter(Boolean)
        .join("，"),
      new Date(revision.time),
    );
  if (
    intelligence.air_quality.status === "ok" &&
    (intelligence.air_quality.aqi ?? 0) > 100
  )
    save(
      "air:" + input.today,
      "air_quality",
      "空气质量偏差",
      `模型估计 US AQI ${Math.round(intelligence.air_quality.aqi!)}，可考虑调整户外活动`,
      new Date(now.getTime() + HOUR_MS),
      "warning",
    );
  else repository.expireEvent(subject + ":air:" + input.today, now);
  const currentHour = intelligence.solar.hours.find(
    (h) =>
      Date.parse(h.time) <= now.getTime() &&
      Date.parse(h.time) + HOUR_MS > now.getTime(),
  );
  const power = new EnergyRepository(database).getLatest(
    "xiaomi_home",
    input.energySubjectId ?? subject,
    "solar_power_now",
  );
  const hasEvidence =
    intelligence.verification.solar_rows.length >= 14 &&
    currentHour?.low_kwh !== null &&
    currentHour?.low_kwh !== undefined &&
    currentHour.low_kwh > 0.2;
  const fresh =
    power?.quality === "ok" &&
    now.getTime() - Date.parse(power.sourceUpdatedAt) <=
      environment.XIAOMI_TTL_SECONDS * 1000;
  const low =
    hasEvidence &&
    fresh &&
    power!.valueInteger < currentHour!.low_kwh! * 1000 * 0.5;
  const prior = repository.cache<{ since: string | null; status: string }>(
    subject + ":solar_deviation",
  );
  const priorContinuous =
    prior && now.getTime() - Date.parse(prior.fetched_at) < 2 * 60_000;
  const since =
    low && priorContinuous
      ? (prior.value.since ?? now.toISOString())
      : low
        ? now.toISOString()
        : null;
  const state =
    low && since && now.getTime() - Date.parse(since) >= 15 * 60_000
      ? "low"
      : hasEvidence && fresh
        ? "normal"
        : "unknown";
  repository.setCache(subject + ":solar_deviation", now.toISOString(), {
    since,
    status: state,
  });
  if (state === "low")
    save(
      "solar:" + input.today,
      "solar_deviation",
      "发电持续低于预期",
      "已持续至少15分钟，可检查实时天气、遮挡及设备状态",
      new Date(now.getTime() + 30 * 60_000),
      "warning",
    );
  else repository.expireEvent(subject + ":solar:" + input.today, now);
}
