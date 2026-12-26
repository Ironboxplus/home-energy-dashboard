import { z } from "zod";

export const weatherPreferencesSchema = z
  .object({
    reminders: z.boolean().default(true),
    quiet_start: z.number().int().min(0).max(23).default(22),
    quiet_end: z.number().int().min(0).max(23).default(7),
  })
  .strict();
export type WeatherPreferences = z.infer<typeof weatherPreferencesSchema>;

const numberOrNull = z.number().finite().nullable();
export const weatherHourSchema = z
  .object({
    time: z.string().datetime(),
    temperature_c: numberOrNull,
    rain_mm: z.number().finite().nonnegative().nullable(),
    rain_probability: z.number().min(0).max(100).nullable(),
    wind_kmh: z.number().finite().nonnegative().nullable(),
    humidity_pct: z.number().min(0).max(100).nullable(),
    visibility_m: z.number().finite().nonnegative().nullable(),
    cloud_pct: z.number().min(0).max(100).nullable(),
    ghi_wm2: numberOrNull,
    gti_wm2: numberOrNull,
  })
  .strict();
export type WeatherHour = z.infer<typeof weatherHourSchema>;
export const weatherRunSchema = z
  .object({
    solar_model: z
      .object({
        name: z.enum(["linear", "ridge", "physical"]),
        version: z.string(),
        samples: z.number().int().nonnegative(),
      })
      .optional(),
    source: z.string(),
    model: z.string(),
    fetched_at: z.string().datetime(),
    initialized_at: z.string().datetime().nullable(),
    hours: z.array(weatherHourSchema),
    solar_days: z
      .array(z.object({ date: z.string(), predicted_kwh: numberOrNull }))
      .default([]),
  })
  .strict();
export type WeatherRun = z.infer<typeof weatherRunSchema>;
export const weatherEventSchema = z
  .object({
    id: z.string(),
    kind: z.enum([
      "official",
      "rain",
      "forecast_change",
      "solar_deviation",
      "air_quality",
    ]),
    title: z.string(),
    detail: z.string(),
    expires_at: z.string().datetime(),
    updated_at: z.string().datetime(),
    revision: z.number().int().positive(),
    severity: z.enum(["info", "warning", "danger"]),
    sender: z.string().nullable(),
    effective_at: z.string().datetime().nullable(),
    attribution: z.array(z.string()),
  })
  .strict();
export type WeatherEvent = z.infer<typeof weatherEventSchema>;
export const weatherIntelligenceSchema = z
  .object({
    sources: z.array(
      z.object({
        name: z.string(),
        model: z.string(),
        status: z.enum(["ok", "stale", "missing", "unconfigured"]),
        fetched_at: z.string().datetime().nullable(),
        error: z.string().nullable(),
      }),
    ),
    hours: z.array(
      z.object({
        time: z.string().datetime(),
        temperature_c: numberOrNull,
        temperature_low_c: numberOrNull,
        temperature_high_c: numberOrNull,
        rain_probability: numberOrNull,
        rain_low_mm: numberOrNull,
        rain_high_mm: numberOrNull,
        model_count: z.number().int(),
        weights: z.record(z.string(), z.number()),
      }),
    ),
    revisions: z.array(
      z.object({
        time: z.string().datetime(),
        temperature_delta_c: numberOrNull,
        rain_probability_delta: numberOrNull,
      }),
    ),
    verification: z.object({
      basis: z.literal("saved_forecast"),
      scores: z.array(
        z.object({
          model: z.string(),
          lead_hours: z.number(),
          samples: z.number().int(),
          temperature_mae_c: numberOrNull,
          solar_mae_kwh: numberOrNull,
        }),
      ),
      rain_scores: z.array(
        z.object({
          model: z.string(),
          lead_hours: z.number(),
          samples: z.number().int(),
          brier: z.number().min(0).max(1),
        }),
      ),
      solar_rows: z.array(
        z.object({
          date: z.string(),
          predicted_kwh: z.string(),
          measured_kwh: z.string(),
          error_kwh: z.string(),
          error_pct: z.string().nullable(),
        }),
      ),
    }),
    nowcast: z.object({
      status: z.enum(["ok", "stale", "missing", "unconfigured"]),
      fetched_at: z.string().datetime().nullable(),
      summary: z.string().nullable(),
      points: z.array(
        z.object({
          time: z.string().datetime(),
          precip_mm: z.number().nonnegative(),
        }),
      ),
      attribution: z.array(z.string()),
    }),
    air_quality: z.object({
      status: z.enum(["ok", "stale", "missing"]),
      fetched_at: z.string().datetime().nullable(),
      aqi: numberOrNull,
      pm25: numberOrNull,
      attribution: z.string(),
    }),
    solar: z.object({
      method: z.enum(["physical", "calibrated", "unavailable"]),
      remaining_today_kwh: numberOrNull,
      today_total_kwh: numberOrNull,
      hours: z.array(
        z.object({
          time: z.string().datetime(),
          energy_kwh: numberOrNull,
          low_kwh: numberOrNull,
          high_kwh: numberOrNull,
        }),
      ),
      deviation: z.enum(["normal", "low", "unknown"]),
    }),
    events: z.array(weatherEventSchema),
    scheduler: z.array(
      z.object({
        job: z.string(),
        next_at: z.string(),
        last_ok_at: z.string().nullable(),
        failures: z.number(),
        requests_month: z.number(),
      }),
    ),
  })
  .strict();
export type WeatherIntelligence = z.infer<typeof weatherIntelligenceSchema>;
