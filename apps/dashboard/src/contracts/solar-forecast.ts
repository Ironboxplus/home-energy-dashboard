import { z } from "zod";
import { weatherIntelligenceSchema } from "@/contracts/weather-intelligence";

// Contract for the solar-forecast third domain. Kept in its own file (like
// contracts/observability.ts) because its detail payload is materially
// richer than the other two domains' series and would bloat the shared
// dashboard snapshot if inlined there. Only a lean summary
// (solarForecastCardSchema) is embedded into dashboard.ts.

export const solarForecastModeSchema = z.enum(["conditions", "measured", "seasonal"]);

export const solarForecastCardSchema = z.object({
  mode: solarForecastModeSchema,
  sample_count: z.number().int().nonnegative(),
  days_until_measured_mode: z.number().int().nonnegative().nullable(),
  tomorrow_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  condition_label: z.string().min(1),
  sunshine_hours: z.number().nullable(),
  radiation_delta_pct: z.number().nullable(),
  // PLAN_UI_FIX_3 §10: the day-over-day change in *predicted generation*,
  // distinct from radiation_delta_pct's irradiance ratio -- see
  // generationDeltaPercent in solar-forecast-presentation.ts for why the two
  // numbers legitimately disagree. Any label that says "发电" must read this
  // field, not radiation_delta_pct. today_predicted_kwh is the other half of
  // the pairing: the same-unit figure a reader can check the ratio against.
  generation_delta_pct: z.number().nullable(),
  today_predicted_kwh: z.string().nullable(),
  // Never populated (stays null) below the measured-mode sample threshold:
  // conditions-only mode must never show a fabricated kWh figure.
  predicted_kwh: z.string().nullable(),
  delta_kwh: z.string().nullable(),
  // PLAN_UI_FIX_5 §3: starts *today*, not tomorrow -- renamed from the old
  // next_3_days, which named a window it did not actually cover. The card's
  // headline (generation_delta_pct) is tomorrow relative to today, so this
  // sparkline needs today's own point for that comparison to be legible.
  three_day_outlook: z.array(z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    predicted_kwh: z.string().nullable(),
    ghi_kwh_m2: z.number().nullable(),
  })),
  freshness_status: z.enum(["ok", "stale", "missing"]),
}).strict();

export type SolarForecastCard = z.infer<typeof solarForecastCardSchema>;

export const solarForecastDailyBarSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  ghi_kwh_m2: z.number().nullable(),
  radiation_sum_mj: z.number().nullable(),
  cloud_cover_avg: z.number().nullable(),
  predicted_kwh: z.string().nullable(),
  band: z.enum(["high", "mid", "low"]).nullable(),
  is_forecast: z.boolean(),
  // PLAN_UI_FIX_3 §9.4: real weather per day, not just irradiance. All
  // nullable -- a partial upstream response can carry GHI without every
  // weather field, and a missing reading must never render as 0.
  // weather_code is a WMO code (domain/presentation/weather-code.ts maps it
  // to an icon/label); temperatures are °C, precipitation_sum_mm is mm,
  // precipitation_probability_max_pct is %, wind speeds are km/h,
  // wind_direction_dominant_deg is degrees, uv_index_max is the UV index.
  weather_code: z.number().nullable(),
  temperature_max_c: z.number().nullable(),
  temperature_min_c: z.number().nullable(),
  precipitation_sum_mm: z.number().nullable(),
  precipitation_probability_max_pct: z.number().nullable(),
  wind_speed_max_kmh: z.number().nullable(),
  wind_gusts_max_kmh: z.number().nullable(),
  wind_direction_dominant_deg: z.number().nullable(),
  uv_index_max: z.number().nullable(),
  sunshine_hours: z.number().nullable(),
  sunrise: z.string().nullable(),
  sunset: z.string().nullable(),
}).strict();

export const solarForecastHourlyPointSchema = z.object({
  time: z.string(),
  ghi: z.number().nullable(),
  dni: z.number().nullable(),
  gti: z.number().nullable(),
  direct_radiation: z.number().nullable(),
  diffuse_radiation: z.number().nullable(),
  // Extraterrestrial ceiling, used client-side to derive the clear-sky index
  // (chart_efficiency) without a separate endpoint round trip.
  terrestrial_radiation: z.number().nullable(),
  cloud_cover: z.number().nullable(),
  // PLAN_UI_FIX_3 §9: real weather per hour. Units confirmed against a real
  // Open-Meteo response: precipitation_mm is mm, precipitation_probability_pct
  // is %, wind speeds are km/h, visibility_m is metres, relative_humidity_pct
  // is %.
  weather_code: z.number().nullable(),
  temperature_c: z.number().nullable(),
  precipitation_mm: z.number().nullable(),
  precipitation_probability_pct: z.number().nullable(),
  wind_speed_kmh: z.number().nullable(),
  wind_gusts_kmh: z.number().nullable(),
  visibility_m: z.number().nullable(),
  relative_humidity_pct: z.number().nullable(),
}).strict();

export type SolarForecastHourlyPoint = z.infer<typeof solarForecastHourlyPointSchema>;

// One day's full hourly breakdown -- the day-weather dialog's data source
// for whichever of the 16 forecast days a reader taps (PLAN_UI_FIX_3 §9.5).
export const solarForecastDailyHourlyGroupSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  hours: z.array(solarForecastHourlyPointSchema),
}).strict();

export const solarForecastBacktestRowSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  predicted_kwh: z.string(),
  measured_kwh: z.string(),
  error_kwh: z.string(),
  error_pct: z.string().nullable(),
}).strict();

export const solarForecastMonthlyEstimateSchema = z.object({
  month: z.number().int().min(1).max(12),
  ghi_kwh_m2: z.number(),
  source: z.enum(["observed", "modeled"]),
  predicted_kwh: z.string(),
}).strict();

export const solarForecastDetailSchema = z.object({
  intelligence: weatherIntelligenceSchema.optional(),
  schema_version: z.literal("1.0"),
  generated_at: z.string().datetime(),
  mode: solarForecastModeSchema,
  location: z.object({ latitude: z.number(), longitude: z.number(), tilt: z.number(), azimuth: z.number() }).strict(),
  freshness: z.object({ status: z.enum(["ok", "stale", "missing"]), fetched_at: z.string().datetime().nullable() }).strict(),
  calibration: z.object({
    model: z.enum(["linear", "ridge"]).optional(),
    validation_samples: z.number().int().nonnegative().optional(),
    baseline_mae_kwh: z.number().nullable().optional(),
    candidate_mae_kwh: z.number().nullable().optional(),
    sample_count: z.number().int().nonnegative(),
    days_until_measured_mode: z.number().int().nonnegative().nullable(),
    days_until_seasonal_mode: z.number().int().nonnegative().nullable(),
    r2: z.number().nullable(),
    slope: z.number().nullable(),
    intercept: z.number().nullable(),
  }).strict(),
  // Same field, same meaning as solarForecastCardSchema's radiation_delta_pct
  // above: tomorrow's forecast irradiance as a percentage change from
  // today's. Populated server-side (radiationDeltaPercent in
  // solar-forecast-presentation.ts) rather than left for the client to
  // derive from daily_forecast[0]/tomorrow.ghi_kwh_m2, so every surface that
  // states this figure reads the same number.
  radiation_delta_pct: z.number().nullable(),
  // PLAN_UI_FIX_3 §10: same pairing, same meaning as
  // solarForecastCardSchema's own generation_delta_pct/today_predicted_kwh
  // above -- see generationDeltaPercent in solar-forecast-presentation.ts.
  generation_delta_pct: z.number().nullable(),
  today_predicted_kwh: z.string().nullable(),
  tomorrow: z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    condition_label: z.string(),
    cloud_cover_avg: z.number().nullable(),
    sunshine_hours: z.number().nullable(),
    daylight_hours: z.number().nullable(),
    sunrise: z.string().nullable(),
    sunset: z.string().nullable(),
    ghi_kwh_m2: z.number().nullable(),
    predicted_kwh: z.string().nullable(),
  }).strict(),
  daily_forecast: z.array(solarForecastDailyBarSchema),
  hourly_tomorrow: z.array(solarForecastHourlyPointSchema),
  // PLAN_UI_FIX_3 §9.5: per-day hourly weather for the day-detail dialog,
  // scoped to the same today..+15 window as daily_forecast.
  hourly_by_date: z.array(solarForecastDailyHourlyGroupSchema),
  // Openly exposes forecast-vs-actual error for the past N completed days;
  // this is never hidden even though the model is the product's own.
  backtest: z.array(solarForecastBacktestRowSchema),
  // Only populated at >=30 completed samples (seasonal tier); null otherwise.
  seasonal: z.object({
    monthly: z.array(solarForecastMonthlyEstimateSchema),
    annual_estimate_kwh: z.string(),
  }).strict().nullable(),
}).strict();

export type SolarForecastDetail = z.infer<typeof solarForecastDetailSchema>;
