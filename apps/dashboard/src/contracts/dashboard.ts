import { z } from "zod";
import { solarForecastCardSchema } from "@/contracts/solar-forecast";

export const freshnessSchema = z.object({
  status: z.enum(["ok", "stale", "missing"]),
  source_updated_at: z.string().datetime().nullable(),
  collected_at: z.string().datetime().nullable(),
  persisted_quality: z.enum(["ok", "estimated", "missing", "reset_detected"]).nullable(),
});

// grid_daily_window and solar_daily_window are the same contract shape
// applied to two different subjects — every field, regex and status value is
// identical. Declaring it once means a future status value or period_type can
// only ever be added to both at the same time; two inline copies could drift
// silently past each other, which is precisely how the two calendars would
// start disagreeing about what "missing" means.
const dailyCalendarWindowSchema = z.object({
  period_type: z.enum(["rolling_30_days", "full_history"]),
  time_zone: z.literal("Asia/Shanghai"),
  range_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  range_end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  complete_through: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  cells: z.array(z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    status: z.enum(["observed", "pending", "missing", "future"]),
    kwh: z.string().nullable(),
    source_updated_at: z.string().datetime().nullable(),
  })),
});

export const dashboardSnapshotSchema = z.object({
  schema_version: z.literal("1.0"),
  snapshot_version: z.string().regex(/^[a-f0-9]{64}$/),
  generated_at: z.string().datetime(),
  summary: z.object({
    grid_yesterday_kwh: z.string().nullable(),
    grid_month_kwh: z.string().nullable(),
    grid_latest_settled_month_charge_cny: z.string().nullable(),
    solar_energy_today_kwh: z.string().nullable(),
    solar_energy_month_kwh: z.string().nullable(),
    solar_power_w: z.string().nullable(),
  }),
  series: z.object({
    grid_daily: z.array(z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      kwh: z.string(),
      charge_cny: z.string().nullable(),
      charge_quality: z.enum(["ok", "estimated", "missing"]),
      source_updated_at: z.string().datetime(),
    })),
    solar_daily: z.array(z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      kwh: z.string(),
      source_updated_at: z.string().datetime(),
    })),
    grid_monthly: z.array(z.object({
      month: z.string().regex(/^\d{4}-\d{2}$/),
      kwh: z.string().nullable(),
      charge_cny: z.string().nullable(),
      source_updated_at: z.string().datetime(),
    })),
    // v2 additive: the Miot `Energy Month` snapshot, persisted monthly
    // starting 2026-09. Older months genuinely do not exist (never taken
    // from HA, never fabricated as zero) so this array simply starts short.
    solar_monthly: z.array(z.object({
      month: z.string().regex(/^\d{4}-\d{2}$/),
      kwh: z.string().nullable(),
      source_updated_at: z.string().datetime(),
    })).optional(),
    // v2 additive: real per-day valley/flat/peak/tip split, previously
    // discarded wholesale from HA's daily_history attribute.
    grid_tou_daily: z.array(z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      valley_kwh: z.string(),
      flat_kwh: z.string(),
      peak_kwh: z.string(),
      tip_kwh: z.string(),
      consistency_status: z.enum(["ok", "mismatch"]),
      source_updated_at: z.string().datetime(),
    })).optional(),
  }),
  freshness: z.object({
    state_grid: freshnessSchema,
    xiaomi_home: freshnessSchema,
  }),
  sync: z.object({
    last_sync_run_id: z.string().nullable(),
    status: z.enum(["idle", "running", "succeeded", "failed"]),
    // Real value from the most recent sync_runs row with status='succeeded'
    // (PLAN_UI_FIX_2 §12.4) -- not synthesized from the current run's own
    // timestamp, which is null whenever the pipeline is presently failing
    // and so cannot answer "when did this last actually work".
    last_success_at: z.string().datetime().nullable(),
  }),
  // v2 is additive: existing v1 consumers may continue reading summary/series/freshness.
  // period_type gained "full_history" (widened from the old fixed 30-day
  // lookback); "rolling_30_days" is kept in the enum for back-compat typing.
  calendar: z.object({
    grid_daily_window: dailyCalendarWindowSchema,
    solar_daily_window: dailyCalendarWindowSchema,
  }).optional(),
  // v2 additive: OVERVIEW.md core scenario #3 ("当前余额或应交金额"). Severity
  // escalates to "warning" when a real owe or penalty amount is present.
  account: z.object({
    balance_cny: z.string().nullable(),
    history_owe_cny: z.string().nullable(),
    penalty_cny: z.string().nullable(),
    balance_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
    severity: z.enum(["normal", "warning"]),
    source_updated_at: z.string().datetime().nullable(),
  }).optional(),
  // v2 additive: latest-month time-of-use aggregate, feeding a plain-language
  // "多数用电在谷段" style conclusion in the presentation layer.
  tou: z.object({
    month: z.string().regex(/^\d{4}-\d{2}$/).nullable(),
    valley_kwh: z.string().nullable(),
    flat_kwh: z.string().nullable(),
    peak_kwh: z.string().nullable(),
    tip_kwh: z.string().nullable(),
    valley_percent: z.number().nullable(),
    flat_percent: z.number().nullable(),
    peak_percent: z.number().nullable(),
    tip_percent: z.number().nullable(),
  }).optional(),
  // v2 additive: annual cumulative usage/charge for the detail page footer.
  yearly: z.object({
    year: z.string().regex(/^\d{4}$/).nullable(),
    grid_energy_year_kwh: z.string().nullable(),
    grid_charge_year_cny: z.string().nullable(),
    source_updated_at: z.string().datetime().nullable(),
  }).optional(),
  // v2 additive: inverter plug temperature, a real safety signal (49-55 C
  // measured under 1500W+ load). No threshold is asserted here; display only.
  // small_inverter_missing (2026-12-17): true when the HA combined template
  // fell back to the big inverter alone so the UI can badge it plainly.
  inverter: z.object({
    temperature_c: z.string().nullable(),
    source_updated_at: z.string().datetime().nullable(),
    small_inverter_missing: z.boolean().optional(),
  }).optional(),
  domains: z.array(z.object({
    id: z.enum(["state-grid", "solar-inverter", "solar-forecast"]),
    href: z.string().startsWith("/energy/"),
    title: z.string().min(1),
    primary: z.object({ key: z.string(), value: z.string().nullable(), unit: z.string(), observed_at: z.string().datetime().nullable() }),
    secondary: z.array(z.object({ key: z.string(), value: z.string().nullable(), unit: z.string(), observed_at: z.string().datetime().nullable() })),
  })).optional(),
  // v2.1 is additive: the third "solar forecast" board's rich detail lives
  // behind /api/v1/solar/forecast; only a lean home-card summary is inlined
  // here so existing consumers of the dashboard snapshot are unaffected.
  solar_forecast_card: solarForecastCardSchema.optional(),
  realtime: z.object({
    solar_power_samples: z.array(z.object({
      observed_at: z.string().datetime(),
      value_integer: z.number().int(),
      unit: z.literal("w"),
      source_updated_at: z.string().datetime(),
    })),
    // v2.2 additive: PLAN_UI_FIX_5 §2.4. The two Shanghai calendar dates the
    // fixed 24h power window can touch, carrying the day's raw
    // solar_forecast_daily sunrise/sunset wall-clock strings so the client
    // can compute night shading itself (domain/daylight.ts) -- a derived
    // instant, never the household's raw coordinates.
    daylight: z.array(z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      sunrise: z.string().nullable(),
      sunset: z.string().nullable(),
    })).optional(),
  }).optional(),
});

export type DashboardSnapshot = z.infer<typeof dashboardSnapshotSchema>;

export const apiErrorSchema = z.object({
  error: z.object({
    // "unauthorized" (401) is distinct from "forbidden" (403): every camera
    // denial turns into an allow the moment the user approves the device, so
    // it is an authentication state, not a permission one (PLAN_CAMERA §7.2).
    code: z.enum(["forbidden", "unauthorized", "validation_error", "upstream_unavailable", "no_cached_data", "rate_limited", "pairing_disabled", "internal_error"]),
    message: z.string().min(1),
    request_id: z.string().uuid(),
  }),
});

export type ApiError = z.infer<typeof apiErrorSchema>;
export type ApiErrorCode = ApiError["error"]["code"];
