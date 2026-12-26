import "server-only";
import { readFileSync } from "node:fs";
import { sign } from "node:crypto";
import { z } from "zod";
import type {
  WeatherRun,
  WeatherEvent,
} from "@/contracts/weather-intelligence";
import type { WeatherConfig } from "@/server/config/weather-config";

const nums = z.array(z.number().finite().nullable()).optional();
const modelSchema = z.object({
  hourly: z.object({
    time: z.array(z.string()),
    temperature_2m: nums,
    precipitation: nums,
    precipitation_probability: nums,
    wind_speed_10m: nums,
    relative_humidity_2m: nums,
    visibility: nums,
    cloud_cover: nums,
    shortwave_radiation: nums,
    global_tilted_irradiance: nums,
  }),
});
export async function weatherJson(
  url: URL,
  headers: Record<string, string> = {},
  timeout = 15_000,
): Promise<unknown> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeout),
    headers,
    cache: "no-store",
    redirect: "error",
  });
  if (!response.ok) throw new Error("weather_upstream_unavailable");
  return response.json();
}
export async function fetchModel(
  baseUrl: string,
  model: string,
  location: { latitude: number; longitude: number },
): Promise<WeatherRun> {
  const url = new URL("/v1/forecast", baseUrl);
  for (const [key, value] of Object.entries({
    latitude: location.latitude,
    longitude: location.longitude,
    models: model,
    forecast_days: 7,
    timezone: "UTC",
    hourly:
      "temperature_2m,precipitation,precipitation_probability,wind_speed_10m,relative_humidity_2m,visibility,cloud_cover,shortwave_radiation",
  }))
    url.searchParams.set(key, String(value));
  const response = modelSchema.parse(await weatherJson(url));
  const h = response.hourly;
  if (!h.time.length || h.time.length !== h.temperature_2m?.length)
    throw new Error("invalid_weather_measurement");
  return {
    source: "open_meteo",
    model,
    fetched_at: new Date().toISOString(),
    initialized_at: null,
    solar_days: [],
    hours: h.time.map((time, i) => ({
      time: new Date(time + "Z").toISOString(),
      temperature_c: h.temperature_2m?.[i] ?? null,
      rain_mm: h.precipitation?.[i] ?? null,
      rain_probability: h.precipitation_probability?.[i] ?? null,
      wind_kmh: h.wind_speed_10m?.[i] ?? null,
      humidity_pct: h.relative_humidity_2m?.[i] ?? null,
      visibility_m: h.visibility?.[i] ?? null,
      cloud_pct: h.cloud_cover?.[i] ?? null,
      ghi_wm2: h.shortwave_radiation?.[i] ?? null,
      gti_wm2: null,
    })),
  };
}
export async function fetchAir(location: {
  latitude: number;
  longitude: number;
}) {
  const url = new URL("https://air-quality-api.open-meteo.com/v1/air-quality");
  for (const [k, v] of Object.entries({
    latitude: location.latitude,
    longitude: location.longitude,
    timezone: "UTC",
    hourly: "us_aqi,pm2_5",
    forecast_days: 3,
  }))
    url.searchParams.set(k, String(v));
  const body = z
    .object({
      hourly: z.object({
        time: z.array(z.string()),
        us_aqi: nums,
        pm2_5: nums,
      }),
    })
    .parse(await weatherJson(url));
  return {
    fetched_at: new Date().toISOString(),
    hours: body.hourly.time.map((time, i) => ({
      time: new Date(time + "Z").toISOString(),
      aqi: body.hourly.us_aqi?.[i] ?? null,
      pm25: body.hourly.pm2_5?.[i] ?? null,
    })),
  };
}
function qweatherHeaders(
  config: NonNullable<WeatherConfig["qweather"]>,
  now: Date,
) {
  const encode = (o: unknown) =>
    Buffer.from(JSON.stringify(o)).toString("base64url");
  const input =
    encode({ alg: "EdDSA", kid: config.key_id }) +
    "." +
    encode({
      sub: config.project_id,
      iat: Math.floor(now.getTime() / 1000) - 30,
      exp: Math.floor(now.getTime() / 1000) + 900,
    });
  const jwt =
    input +
    "." +
    sign(
      null,
      Buffer.from(input),
      readFileSync(config.private_key_file, "utf8"),
    ).toString("base64url");
  return { Authorization: "Bearer " + jwt };
}
export async function fetchNowcast(
  config: NonNullable<WeatherConfig["qweather"]>,
  location: { latitude: number; longitude: number },
  now: Date,
) {
  const url = new URL("/v7/minutely/5m", config.host);
  url.searchParams.set(
    "location",
    `${location.longitude.toFixed(2)},${location.latitude.toFixed(2)}`,
  );
  const body = z
    .object({
      code: z.literal("200"),
      updateTime: z.string(),
      summary: z.string(),
      minutely: z.array(z.object({ fxTime: z.string(), precip: z.string() })),
      refer: z.object({ sources: z.array(z.string()) }).optional(),
    })
    .parse(await weatherJson(url, qweatherHeaders(config, now)));
  return {
    fetched_at: now.toISOString(),
    updated_at: new Date(body.updateTime).toISOString(),
    summary: body.summary,
    points: body.minutely.map((p) => ({
      time: new Date(p.fxTime).toISOString(),
      precip_mm: z.coerce.number().finite().nonnegative().parse(p.precip),
    })),
    attribution: body.refer?.sources ?? ["QWeather"],
  };
}
const alertSchema = z.object({
  id: z.string(),
  senderName: z.string().nullable(),
  issuedTime: z.string(),
  messageType: z.object({
    code: z.string(),
    supersedes: z.array(z.string()).default([]),
  }),
  severity: z.string().nullable(),
  effectiveTime: z.string(),
  expireTime: z.string(),
  headline: z.string(),
  description: z.string(),
  instruction: z.string().nullable(),
});
export async function fetchWarnings(
  config: NonNullable<WeatherConfig["qweather"]>,
  location: { latitude: number; longitude: number },
  now: Date,
) {
  const url = new URL(
    `/weatheralert/v1/current/${location.latitude.toFixed(2)}/${location.longitude.toFixed(2)}`,
    config.host,
  );
  const body = z
    .object({
      metadata: z.object({ attributions: z.array(z.string()) }),
      alerts: z.array(alertSchema),
    })
    .parse(await weatherJson(url, qweatherHeaders(config, now)));
  return {
    fetched_at: now.toISOString(),
    cancel: body.alerts.flatMap((a) =>
      a.messageType.supersedes.map((id) => "official:" + id),
    ),
    events: body.alerts
      .filter((a) => a.messageType.code !== "cancel")
      .map(
        (a): Omit<WeatherEvent, "revision"> => ({
          id: "official:" + a.id,
          kind: "official",
          title: a.headline,
          detail: [a.description, a.instruction].filter(Boolean).join("\n"),
          expires_at: new Date(a.expireTime).toISOString(),
          updated_at: new Date(a.issuedTime).toISOString(),
          effective_at: new Date(a.effectiveTime).toISOString(),
          severity:
            a.severity === "severe" || a.severity === "extreme"
              ? "danger"
              : "warning",
          sender: a.senderName,
          attribution: body.metadata.attributions,
        }),
      ),
  };
}
export async function fetchObservation(
  config: NonNullable<WeatherConfig["qweather"]>,
  location: { latitude: number; longitude: number },
  now: Date,
) {
  const url = new URL(
    `/weather/v1/current/${location.latitude.toFixed(2)}/${location.longitude.toFixed(2)}`,
    config.host,
  );
  const body = z
    .object({
      temperature: z.object({
        value: z.number().finite(),
        unit: z.literal("°C"),
      }),
      precipitation: z.object({
        amount: z.object({
          value: z.number().finite().nonnegative(),
          unit: z.literal("mm"),
        }),
      }),
      metadata: z.object({ attributions: z.array(z.string()) }),
    })
    .parse(await weatherJson(url, qweatherHeaders(config, now)));
  const retrieved = new Date();
  const rounded = Math.round(retrieved.getTime() / 3_600_000) * 3_600_000;
  const aligned = Math.abs(rounded - retrieved.getTime()) <= 5 * 60_000;
  // v1 exposes a gridded current-weather reference, not a timestamped household gauge observation.
  // Retain retrieval time as the reference time; only score hourly rain when aligned to the hour.
  return {
    time: new Date(rounded).toISOString(),
    observed_at: retrieved.toISOString(),
    temperature: body.temperature.value,
    precipitation: aligned ? body.precipitation.amount.value : null,
    attribution: body.metadata.attributions,
  };
}
