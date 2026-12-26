import "server-only";

import { z } from "zod";

// Mirrors src/server/home-assistant/client.ts: Zod-validated response, a
// short request timeout via AbortController, and one bounded retry that only
// fires for genuine transport failures (never for a parsed HTTP/schema error).
export class OpenMeteoUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpenMeteoUnavailableError";
  }
}

class OpenMeteoTransportError extends OpenMeteoUnavailableError {}

const nullableNumberArray = z.array(z.number().nullable()).optional();
const nullableStringArray = z.array(z.string().nullable()).optional();

const openMeteoResponseSchema = z.object({
  timezone: z.string(),
  hourly: z.object({
    time: z.array(z.string()),
    shortwave_radiation: nullableNumberArray,
    direct_normal_irradiance: nullableNumberArray,
    global_tilted_irradiance: nullableNumberArray,
    direct_radiation: nullableNumberArray,
    diffuse_radiation: nullableNumberArray,
    terrestrial_radiation: nullableNumberArray,
    cloud_cover: nullableNumberArray,
    // PLAN_UI_FIX_3 §9: real weather, not just irradiance. Units confirmed
    // against a real Open-Meteo response's own `hourly_units`: weather_code
    // is a WMO code, visibility is metres, wind_speed/gusts are km/h,
    // precipitation is mm, precipitation_probability is %.
    weather_code: nullableNumberArray,
    temperature_2m: nullableNumberArray,
    precipitation: nullableNumberArray,
    precipitation_probability: nullableNumberArray,
    wind_speed_10m: nullableNumberArray,
    wind_gusts_10m: nullableNumberArray,
    visibility: nullableNumberArray,
    relative_humidity_2m: nullableNumberArray,
  }).passthrough(),
  daily: z.object({
    time: z.array(z.string()),
    shortwave_radiation_sum: nullableNumberArray,
    sunshine_duration: nullableNumberArray,
    daylight_duration: nullableNumberArray,
    sunrise: nullableStringArray,
    sunset: nullableStringArray,
    weather_code: nullableNumberArray,
    temperature_2m_max: nullableNumberArray,
    temperature_2m_min: nullableNumberArray,
    precipitation_sum: nullableNumberArray,
    precipitation_probability_max: nullableNumberArray,
    wind_speed_10m_max: nullableNumberArray,
    wind_gusts_10m_max: nullableNumberArray,
    wind_direction_10m_dominant: nullableNumberArray,
    uv_index_max: nullableNumberArray,
  }).passthrough(),
}).passthrough();

export type OpenMeteoHourly = {
  time: string[];
  ghi: Array<number | null>;
  dni: Array<number | null>;
  gti: Array<number | null>;
  direct: Array<number | null>;
  diffuse: Array<number | null>;
  terrestrial: Array<number | null>;
  cloudCover: Array<number | null>;
  weatherCode: Array<number | null>;
  temperatureC: Array<number | null>;
  precipitationMm: Array<number | null>;
  precipitationProbabilityPct: Array<number | null>;
  windSpeedKmh: Array<number | null>;
  windGustsKmh: Array<number | null>;
  visibilityM: Array<number | null>;
  relativeHumidityPct: Array<number | null>;
};

export type OpenMeteoDaily = {
  time: string[];
  radiationSumMj: Array<number | null>;
  sunshineDurationS: Array<number | null>;
  daylightDurationS: Array<number | null>;
  sunrise: Array<string | null>;
  sunset: Array<string | null>;
  weatherCode: Array<number | null>;
  temperatureMaxC: Array<number | null>;
  temperatureMinC: Array<number | null>;
  precipitationSumMm: Array<number | null>;
  precipitationProbabilityMaxPct: Array<number | null>;
  windSpeedMaxKmh: Array<number | null>;
  windGustsMaxKmh: Array<number | null>;
  windDirectionDominantDeg: Array<number | null>;
  uvIndexMax: Array<number | null>;
};

export type OpenMeteoForecast = { hourly: OpenMeteoHourly; daily: OpenMeteoDaily };

export type OpenMeteoForecastParams = {
  latitude: number;
  longitude: number;
  tilt: number;
  azimuth: number;
  /** Historical days to include (verified production default: 92). */
  pastDays?: number;
  /** Forecast days to include (verified production default: 16). */
  forecastDays?: number;
};

const DEFAULT_PAST_DAYS = 92;
const DEFAULT_FORECAST_DAYS = 16;
// PLAN_UI_FIX_3 §9.1/§12: every new weather field rides the one existing
// request this client already makes — confirmed against a real Open-Meteo
// response that the whole list below comes back together, HTTP 200, no API
// key. Adding a field here must never grow into a second request path.
const HOURLY_FIELDS = [
  "terrestrial_radiation",
  "global_tilted_irradiance",
  "direct_normal_irradiance",
  "diffuse_radiation",
  "direct_radiation",
  "shortwave_radiation",
  "cloud_cover",
  "weather_code",
  "temperature_2m",
  "precipitation",
  "precipitation_probability",
  "wind_speed_10m",
  "wind_gusts_10m",
  "visibility",
  "relative_humidity_2m",
].join(",");
const DAILY_FIELDS = [
  "shortwave_radiation_sum",
  "sunshine_duration",
  "daylight_duration",
  "sunset",
  "sunrise",
  "weather_code",
  "temperature_2m_max",
  "temperature_2m_min",
  "precipitation_sum",
  "precipitation_probability_max",
  "wind_speed_10m_max",
  "wind_gusts_10m_max",
  "wind_direction_10m_dominant",
  "uv_index_max",
].join(",");

export class OpenMeteoClient {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
    private readonly beforeRequest?: () => void,
  ) {}

  async getForecast(params: OpenMeteoForecastParams): Promise<OpenMeteoForecast> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.requestOnce(params);
      } catch (error) {
        if (!(error instanceof OpenMeteoTransportError) || attempt === 1) {
          throw error;
        }
      }
    }
    throw new OpenMeteoUnavailableError("Open-Meteo request exhausted its retry budget");
  }

  private buildUrl(params: OpenMeteoForecastParams): URL {
    const url = new URL("/v1/forecast", this.baseUrl);
    url.searchParams.set("latitude", String(params.latitude));
    url.searchParams.set("longitude", String(params.longitude));
    url.searchParams.set("daily", DAILY_FIELDS);
    url.searchParams.set("hourly", HOURLY_FIELDS);
    url.searchParams.set("timezone", "Asia/Shanghai");
    url.searchParams.set("tilt", String(params.tilt));
    url.searchParams.set("azimuth", String(params.azimuth));
    url.searchParams.set("forecast_days", String(params.forecastDays ?? DEFAULT_FORECAST_DAYS));
    url.searchParams.set("past_days", String(params.pastDays ?? DEFAULT_PAST_DAYS));
    return url;
  }

  private async requestOnce(params: OpenMeteoForecastParams): Promise<OpenMeteoForecast> {
    this.beforeRequest?.();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(this.buildUrl(params), { signal: controller.signal, cache: "no-store" });
      if (!response.ok) {
        throw new OpenMeteoUnavailableError(`Open-Meteo returned HTTP ${response.status}`);
      }
      const body = openMeteoResponseSchema.parse(await response.json());
      return {
        hourly: {
          time: body.hourly.time,
          ghi: body.hourly.shortwave_radiation ?? [],
          dni: body.hourly.direct_normal_irradiance ?? [],
          gti: body.hourly.global_tilted_irradiance ?? [],
          direct: body.hourly.direct_radiation ?? [],
          diffuse: body.hourly.diffuse_radiation ?? [],
          terrestrial: body.hourly.terrestrial_radiation ?? [],
          cloudCover: body.hourly.cloud_cover ?? [],
          weatherCode: body.hourly.weather_code ?? [],
          temperatureC: body.hourly.temperature_2m ?? [],
          precipitationMm: body.hourly.precipitation ?? [],
          precipitationProbabilityPct: body.hourly.precipitation_probability ?? [],
          windSpeedKmh: body.hourly.wind_speed_10m ?? [],
          windGustsKmh: body.hourly.wind_gusts_10m ?? [],
          visibilityM: body.hourly.visibility ?? [],
          relativeHumidityPct: body.hourly.relative_humidity_2m ?? [],
        },
        daily: {
          time: body.daily.time,
          radiationSumMj: body.daily.shortwave_radiation_sum ?? [],
          sunshineDurationS: body.daily.sunshine_duration ?? [],
          daylightDurationS: body.daily.daylight_duration ?? [],
          sunrise: body.daily.sunrise ?? [],
          sunset: body.daily.sunset ?? [],
          weatherCode: body.daily.weather_code ?? [],
          temperatureMaxC: body.daily.temperature_2m_max ?? [],
          temperatureMinC: body.daily.temperature_2m_min ?? [],
          precipitationSumMm: body.daily.precipitation_sum ?? [],
          precipitationProbabilityMaxPct: body.daily.precipitation_probability_max ?? [],
          windSpeedMaxKmh: body.daily.wind_speed_10m_max ?? [],
          windGustsMaxKmh: body.daily.wind_gusts_10m_max ?? [],
          windDirectionDominantDeg: body.daily.wind_direction_10m_dominant ?? [],
          uvIndexMax: body.daily.uv_index_max ?? [],
        },
      };
    } catch (error) {
      if (error instanceof OpenMeteoUnavailableError || error instanceof z.ZodError) {
        throw error;
      }
      throw new OpenMeteoTransportError("Open-Meteo did not respond before the configured timeout");
    } finally {
      clearTimeout(timer);
    }
  }
}
