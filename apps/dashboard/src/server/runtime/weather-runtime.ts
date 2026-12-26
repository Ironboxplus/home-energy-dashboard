import "server-only";
import { getServerEnvironment } from "@/server/env";
import { loadSolarConfig } from "@/server/config/solar-config";
import { loadWeatherConfig } from "@/server/config/weather-config";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { WeatherRepository } from "@/server/db/repositories/weather-repository";
import {
  fetchAir,
  fetchModel,
  fetchNowcast,
  fetchObservation,
  fetchWarnings,
} from "@/server/weather/intelligence-client";
import { refreshSolarForecast } from "@/server/services/refresh-solar-forecast";
import {
  shouldRefreshSolarForecast,
  buildSolarForecastAssemblyInput,
} from "@/server/services/get-solar-forecast";
import { updateWeatherEvents } from "@/server/services/weather-intelligence";
import { logSafe } from "@/server/observability/logger";

export async function tickWeather(): Promise<void> {
  const env = getServerEnvironment();
  if (env.WEATHER_ENABLED !== "1") return;
  const solar = loadSolarConfig(env.DASHBOARD_SOLAR_CONFIG_PATH),
    config = loadWeatherConfig(env.DASHBOARD_WEATHER_CONFIG_PATH);
  const db = createDatabase(env.DASHBOARD_DB_PATH);
  migrateDatabase(db, env.DASHBOARD_MIGRATIONS_DIR);
  const repository = new WeatherRepository(db),
    now = new Date(),
    subject = solar.subject_id;
  const runJob = async (
    name: string,
    interval: number,
    work: () => Promise<void>,
    limit = 5000,
  ) => {
    const started = new Date();
    const key = subject + ":" + name,
      owner = repository.claim(key, started);
    if (!owner) return;
    let ok = false;
    let errorCode: "upstream_unavailable" | "request_budget_exhausted" =
      "upstream_unavailable";
    try {
      if (!repository.reserveRequest(key, started, limit)) {
        errorCode = "request_budget_exhausted";
        throw new Error("request_budget_exhausted");
      }
      await work();
      ok = true;
    } catch {
      logSafe({
        event: "weather.refresh",
        component: "refresh",
        outcome: "degraded",
        safe_error_code: "upstream_unavailable",
      });
    } finally {
      repository.finish(key, owner, new Date(), interval, ok, errorCode);
    }
  };
  try {
    if (shouldRefreshSolarForecast(now)) await refreshSolarForecast();
    // Separate providers are isolated; one model or premium endpoint cannot stop the others.
    await Promise.allSettled(
      config.models.map((model) =>
        runJob(model, env.SOLAR_FORECAST_REFRESH_INTERVAL_SECONDS, async () => {
          repository.saveRun(
            subject,
            await fetchModel(env.OPEN_METEO_BASE_URL, model, solar.location),
          );
        }),
      ),
    );
    if (config.air_quality)
      await runJob("air", 3600, async () => {
        repository.setCache(
          subject + ":air",
          now.toISOString(),
          await fetchAir(solar.location),
        );
      });
    if (config.qweather) {
      const q = config.qweather;
      const prior = repository.cache<Awaited<ReturnType<typeof fetchNowcast>>>(
        subject + ":nowcast",
      );
      const raining = prior?.value.points.some(
        (p) => Date.parse(p.time) > now.getTime() && p.precip_mm > 0,
      );
      await runJob(
        "qweather:nowcast",
        raining ? 300 : 900,
        async () => {
          repository.setCache(
            subject + ":nowcast",
            now.toISOString(),
            await fetchNowcast(q, solar.location, now),
          );
        },
        q.monthly_request_limit,
      );
      await runJob(
        "qweather:warnings",
        900,
        async () => {
          const result = await fetchWarnings(q, solar.location, now);
          for (const id of result.cancel)
            repository.expireEvent(subject + ":" + id, now);
          for (const event of result.events)
            repository.saveEvent(subject, {
              ...event,
              id: subject + ":" + event.id,
            });
        },
        q.monthly_request_limit,
      );
      await runJob(
        "qweather:observation",
        3600,
        async () => {
          const observation = await fetchObservation(q, solar.location, now);
          repository.saveObservation(
            subject,
            "qweather_current_reference",
            observation.time,
            new Date().toISOString(),
            observation.temperature,
            observation.observed_at,
            observation.precipitation,
          );
          repository.setCache(
            subject + ":weather_reference",
            new Date().toISOString(),
            { attribution: observation.attribution },
          );
        },
        q.monthly_request_limit,
      );
    }
    updateWeatherEvents(
      db,
      env,
      buildSolarForecastAssemblyInput(db, env, new Date()),
      new Date(),
    );
    repository.prune(now);
  } finally {
    db.close();
  }
}
type Runtime = {
  timer: ReturnType<typeof setTimeout> | null;
  stopped: boolean;
  active: Promise<void> | null;
};
const key = "__homeWeatherRuntime";
export function startWeatherRuntime(): void {
  const holder = globalThis as typeof globalThis & { [key]?: Runtime };
  if (holder[key]) return;
  if (getServerEnvironment().WEATHER_ENABLED !== "1") return;
  const runtime: Runtime = { timer: null, stopped: false, active: null };
  holder[key] = runtime;
  const step = () => {
    runtime.active = tickWeather()
      .catch(() =>
        logSafe({
          event: "weather.tick",
          component: "refresh",
          outcome: "failure",
          safe_error_code: "refresh_failed",
        }),
      )
      .finally(() => {
        runtime.active = null;
        if (!runtime.stopped) {
          runtime.timer = setTimeout(step, 30_000);
          runtime.timer.unref();
        }
      });
  };
  runtime.timer = setTimeout(step, 1000);
  runtime.timer.unref();
}
export async function stopWeatherRuntime(): Promise<void> {
  const holder = globalThis as typeof globalThis & { [key]?: Runtime },
    runtime = holder[key];
  if (!runtime) return;
  runtime.stopped = true;
  if (runtime.timer) clearTimeout(runtime.timer);
  await runtime.active;
  delete holder[key];
}
