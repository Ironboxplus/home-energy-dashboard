import { z } from "zod";

export const observableComponentSchema = z.enum(["api", "database", "ha_websocket", "sse", "refresh", "observability"]);
export const safeOutcomeSchema = z.enum(["success", "failure", "degraded"]);
// The two upstream data sources a "refresh" event can actually be about. Not
// a general-purpose id: this exists so a refresh-pipeline failure can be
// attributed to the source that produced it (see PLAN_UI_FIX_2 §9.1 — a
// solar-guard rejection on the Xiaomi side was showing up as "国家电网未成
// 功", because every refresh event carried only component:"refresh" with no
// way to tell state_grid and xiaomi_home apart). Deliberately just this
// enum, never an entity id or any household value: this feed is read by a
// public endpoint.
export const observableSourceSchema = z.enum(["state_grid", "xiaomi_home"]);
// The subset of statuses an event's `failure_kind` can carry (PLAN_UI_FIX_2
// §12.3/§12.4) -- our own internal MetricOutcomeStatus vocabulary
// (domain/refresh-outcome.ts), minus "updated"/"not_configured" which are not
// failures at all. This is the "why" half of the structured triple the
// status panel renders on failure; the other half is `metric` below. Both
// are deliberately narrow, our-own-vocabulary values -- never an entity id,
// household value, or raw exception message -- because these routes have no
// authentication (assertSameOrigin only) and are effectively public.
export const observabilityFailureKindSchema = z.enum(["unknown_upstream", "invalid", "unavailable", "empty"]);
export const observabilityEventSchema = z.object({
  occurred_at: z.string().datetime(),
  component: observableComponentSchema,
  // "refresh.partial" is kept only so historical rows already on disk still
  // parse -- production writes it exclusively via "refresh.outcome" going
  // forward (PLAN_UI_FIX_2 §12.8). "refresh.outcome" is written once per
  // source on every refresh, success included, so it can carry either
  // outcome; "refresh.partial" was written only on failure, which is exactly
  // why a recovered source could never clear (see refresh_sources below).
  event: z.enum(["component.status", "request.completed", "refresh.partial", "refresh.outcome", "stream.reset", "browser.metric"]),
  outcome: safeOutcomeSchema,
  safe_error_code: z.enum(["upstream_unavailable", "invalid_measurement", "auth_invalid", "refresh_failed", "storage_unavailable"]).nullable(),
  source: observableSourceSchema.nullable(),
  // Our own metric vocabulary (e.g. "grid_energy_month_current",
  // "solar_daily_guard") -- bounded length, never free text, never an entity
  // id (PLAN_UI_FIX_2 §12.3/§12.4).
  metric: z.string().min(1).max(64).nullable(),
  failure_kind: observabilityFailureKindSchema.nullable(),
}).strict();

export const observabilitySummarySchema = z.object({
  schema_version: z.literal("1.0"),
  generated_at: z.string().datetime(),
  components: z.array(z.object({ component: observableComponentSchema, status: z.enum(["ok", "degraded", "unavailable"]), observed_at: z.string().datetime(), safe_error_code: z.string().nullable() }).strict()),
  minute_buckets: z.array(z.object({ minute: z.string().datetime(), component: observableComponentSchema, count: z.number().int().nonnegative(), failure_count: z.number().int().nonnegative(), p95_ms: z.number().int().nonnegative().nullable() }).strict()),
  // The most recent refresh-outcome event attributed to each source, kept
  // separate from `components` (which stays component-only, e.g. the
  // "refresh" pipeline's aggregate state — still legitimate for its own
  // purposes) so the status pill can fold state_grid's and xiaomi_home's
  // severity independently instead of both inheriting the same blended
  // refresh-pipeline status. This is only ever a true "current state" because
  // refresh-energy-data.ts writes one row per source on *every* refresh,
  // success included (PLAN_UI_FIX_2 §12.8) -- when only failures were
  // written, a source that failed once could never report recovered again,
  // because there was no later event that could move "latest per source"
  // back to ok.
  refresh_sources: z.array(z.object({ source: observableSourceSchema, status: z.enum(["ok", "degraded", "unavailable"]), observed_at: z.string().datetime(), safe_error_code: z.string().nullable() }).strict()),
}).strict();

// PLAN_UI_FIX_2 §12.7: web_vital was removed as a producer -- the app no
// longer shows latency, so every web_vital sample was collected only to be
// discarded server-side (browser-events/route.ts), at the cost of one beacon
// per page load per metric and a share of this route's in-memory write
// budget. What remains is exactly the two real-failure signals the status
// panel uses, and "stream" is the only metric either of them ever carries
// (browser-observability.ts's BrowserMetric).
export const browserEventBatchSchema = z.object({
  events: z.array(z.object({ event: z.enum(["client_error", "sse_watchdog"]), route: z.enum(["dashboard", "details", "status"]), metric: z.enum(["stream"]), value: z.number().finite().min(0).max(60_000) }).strict()).min(1).max(20),
}).strict();

export type ObservabilityEvent = z.infer<typeof observabilityEventSchema>;
export type ObservabilitySummary = z.infer<typeof observabilitySummarySchema>;
export type ObservableSource = z.infer<typeof observableSourceSchema>;
