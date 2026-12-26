import "server-only";

import { dirname } from "node:path";
import { mkdirSync } from "node:fs";
import Database from "better-sqlite3";
import { observabilityEventSchema, observabilitySummarySchema, observableComponentSchema, observableSourceSchema, type ObservabilityEvent, type ObservableSource } from "@/contracts/observability";

type Component = ObservabilityEvent["component"];
type Outcome = ObservabilityEvent["outcome"];
type ComponentRow = { component: Component; status: "ok" | "degraded" | "unavailable"; observed_at: string; safe_error_code: string | null };
type MinuteBucketRow = { minute: string; component: Component; count: number; failure_count: number; p95_ms: number | null };
type EventRow = { occurred_at: string; component: Component; event: ObservabilityEvent["event"]; outcome: Outcome; safe_error_code: ObservabilityEvent["safe_error_code"]; source: ObservableSource | null; metric: ObservabilityEvent["metric"]; failure_kind: ObservabilityEvent["failure_kind"] };
type SourceStateRow = { occurred_at: string; source: ObservableSource; outcome: Outcome; safe_error_code: ObservabilityEvent["safe_error_code"] };

// The single source of truth for which components exist — generating one
// query branch per entry here (not a hand-written list, not a runtime
// `SELECT DISTINCT component`) means a fifth component added to the contract
// automatically gets its own budgeted branch instead of silently falling out
// of the summary.
const SUMMARY_MINUTE_BUCKETS_COMPONENTS = observableComponentSchema.options;
const REFRESH_SOURCES = observableSourceSchema.options;

/**
 * The per-component-budgeted minute-bucket read used by summary(). One
 * `WHERE component = ? ORDER BY minute DESC LIMIT ?` branch per component,
 * UNION ALL'd together. This is deliberately *not* a single
 * `ROW_NUMBER() OVER (PARTITION BY component ...)` query: a window function
 * is computed over every row of the partition before the outer filter can
 * discard any of it, so it still does a full `SCAN` of the whole table (a
 * real ~51k-row measurement: ~36-40ms, no better than the unbounded query it
 * replaced). A per-component `LIMIT`, in contrast, lets each branch's index
 * seek terminate early — `SEARCH ... USING INDEX
 * observability_buckets_component_recent (component=?)` — so cost tracks the
 * ~960 rows actually returned, not the ~40k rows in the table (same
 * measurement: ~0.7-0.9ms). Exported so a real regression test can run
 * `EXPLAIN QUERY PLAN` against this exact statement — the same string
 * actually executed in production — instead of a copy that could drift.
 */
export const SUMMARY_MINUTE_BUCKETS_QUERY = `
  SELECT minute, component, count, failure_count, p95_ms FROM (
    ${SUMMARY_MINUTE_BUCKETS_COMPONENTS.map(() => `
      SELECT * FROM (
        SELECT minute, component, count, failure_count, p95_ms
        FROM observability_minute_buckets
        WHERE component = ?
        ORDER BY minute DESC
        LIMIT ?
      )
    `).join("UNION ALL")}
  )
  ORDER BY minute DESC, component ASC
`;

/**
 * Positional parameters for SUMMARY_MINUTE_BUCKETS_QUERY, in the same
 * (component, limit) pair order as its generated branches. Exported
 * alongside the query so a test can reproduce the exact production call.
 */
export function summaryMinuteBucketsParams(limitPerComponent: number): Array<string | number> {
  return SUMMARY_MINUTE_BUCKETS_COMPONENTS.flatMap((component) => [component, limitPerComponent]);
}

/**
 * The events-list analog of SUMMARY_MINUTE_BUCKETS_QUERY (PLAN_UI_FIX_2
 * §9.2): a chatty component (`browser.metric`, several rows per minute) was
 * evicting a quiet one (`refresh`, at most one row per refresh cycle) out of
 * a single flat `ORDER BY occurred_at DESC LIMIT N` read within minutes —
 * production showed 14+ consecutive refresh.partial/degraded rows over
 * several hours, of which the previous query could surface 0-1. Same shape,
 * same reasoning as the minute-buckets fix: one `WHERE component = ? ORDER
 * BY occurred_at DESC LIMIT ?` branch per component, UNION ALL'd, so each
 * branch's own index seek terminates after its own budget instead of the
 * whole table being sorted first.
 */
export const RECENT_EVENTS_QUERY = `
  SELECT occurred_at, component, event, outcome, safe_error_code, source, metric, failure_kind FROM (
    ${SUMMARY_MINUTE_BUCKETS_COMPONENTS.map(() => `
      SELECT * FROM (
        SELECT occurred_at, component, event, outcome, safe_error_code, source, metric, failure_kind
        FROM observability_events
        WHERE component = ?
        ORDER BY occurred_at DESC
        LIMIT ?
      )
    `).join("UNION ALL")}
  )
  ORDER BY occurred_at DESC, component ASC
`;

/** Positional parameters for RECENT_EVENTS_QUERY, same pairing as summaryMinuteBucketsParams. */
export function recentEventsParams(limitPerComponent: number): Array<string | number> {
  return SUMMARY_MINUTE_BUCKETS_COMPONENTS.flatMap((component) => [component, limitPerComponent]);
}

/**
 * The single most recent "refresh"-component event attributed to each source
 * (PLAN_UI_FIX_2 §9.1), read as that source's current state (§12.8) --
 * correct only because refresh-energy-data.ts writes one such event per
 * source on *every* refresh, success included, not only on failure. One
 * `WHERE component = ? AND source = ? ORDER BY occurred_at DESC LIMIT 1`
 * branch per source, UNION ALL'd — the same per-branch-index-seek shape as
 * the two queries above, sized down to the single latest row per source
 * since that is all severity folding needs.
 */
export const REFRESH_SOURCE_STATE_QUERY = `
  SELECT occurred_at, source, outcome, safe_error_code FROM (
    ${REFRESH_SOURCES.map(() => `
      SELECT * FROM (
        SELECT occurred_at, source, outcome, safe_error_code
        FROM observability_events
        WHERE component = ? AND source = ?
        ORDER BY occurred_at DESC
        LIMIT 1
      )
    `).join("UNION ALL")}
  )
`;

/** Positional (component, source) parameters for REFRESH_SOURCE_STATE_QUERY, one pair per source. */
export function refreshSourceStateParams(): Array<string> {
  return REFRESH_SOURCES.flatMap((source) => ["refresh", source]);
}

export class ObservabilityRepository {
  // Per-component, not global: a single shared LIMIT lets a busy component
  // (e.g. "api", which writes a bucket every minute) fill the whole window
  // and starve quiet ones out entirely, however few rows they have
  // (PLAN_REFACTOR.MD 1.4(a)/4.1). See SUMMARY_MINUTE_BUCKETS_QUERY above for
  // how this limit is applied per component in SQL.
  static readonly PER_COMPONENT_BUCKET_LIMIT = 240;

  // Same per-component budgeting, applied to the events list (PLAN_UI_FIX_2
  // §9.2 — see RECENT_EVENTS_QUERY above). 30 is comfortably above the
  // longest real streak observed in production (14+ consecutive refresh
  // failures) while keeping the worst-case response (30 * 6 components)
  // small for a publicly readable endpoint.
  static readonly PER_COMPONENT_EVENT_LIMIT = 30;

  readonly #database: Database.Database;
  #lastPruneAt = 0;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.#database = new Database(path);
    this.#database.pragma("journal_mode = WAL");
    this.#database.pragma("busy_timeout = 5000");
    this.#database.exec(`
      CREATE TABLE IF NOT EXISTS observability_component_state (
        component TEXT PRIMARY KEY, status TEXT NOT NULL, observed_at TEXT NOT NULL, safe_error_code TEXT
      );
      CREATE TABLE IF NOT EXISTS observability_minute_buckets (
        minute TEXT NOT NULL, component TEXT NOT NULL, count INTEGER NOT NULL, failure_count INTEGER NOT NULL,
        p95_ms INTEGER, PRIMARY KEY (minute, component)
      );
      CREATE TABLE IF NOT EXISTS observability_duration_histogram (
        minute TEXT NOT NULL, component TEXT NOT NULL, duration_ms INTEGER NOT NULL, count INTEGER NOT NULL,
        PRIMARY KEY (minute, component, duration_ms)
      );
      CREATE TABLE IF NOT EXISTS observability_events (
        id INTEGER PRIMARY KEY, occurred_at TEXT NOT NULL, component TEXT NOT NULL, event TEXT NOT NULL,
        outcome TEXT NOT NULL, safe_error_code TEXT, source TEXT, metric TEXT, failure_kind TEXT
      );
      CREATE INDEX IF NOT EXISTS observability_events_recent ON observability_events(occurred_at DESC);
      CREATE INDEX IF NOT EXISTS observability_buckets_recent ON observability_minute_buckets(minute DESC);
      -- Each branch of SUMMARY_MINUTE_BUCKETS_QUERY below seeks this index by
      -- an exact component match and then walks it in (minute DESC) order,
      -- stopping once its own LIMIT is satisfied — a bounded index seek, not
      -- a table scan. Confirmed against a real ~51k-row seeded table:
      -- EXPLAIN QUERY PLAN shows "SEARCH observability_minute_buckets USING
      -- INDEX observability_buckets_component_recent (component=?)" per
      -- branch, never "SCAN observability_minute_buckets".
      CREATE INDEX IF NOT EXISTS observability_buckets_component_recent ON observability_minute_buckets(component, minute DESC);
      -- Same reasoning, for RECENT_EVENTS_QUERY (PLAN_UI_FIX_2 §9.2).
      CREATE INDEX IF NOT EXISTS observability_events_component_recent ON observability_events(component, occurred_at DESC);
    `);
    // `source` did not exist on databases created before PLAN_UI_FIX_2 §9.1;
    // CREATE TABLE IF NOT EXISTS above only shapes a brand-new table, so an
    // already-existing observability_events table needs the column added
    // explicitly. SQLite's ALTER TABLE grammar has no `ADD COLUMN IF NOT
    // EXISTS` form at all (confirmed against the real bundled SQLite 3.53.4:
    // "near \"EXISTS\": syntax error") -- idempotency has to be done by
    // checking PRAGMA table_info first, same as any other defensive ALTER.
    //
    // This must run, and the `source` column must exist, *before* any index
    // mentioning that column is created below -- a legacy database (built
    // from the CREATE TABLE above back when it had no `source` column) hits
    // `CREATE INDEX ... (component, source, ...)` with no such column yet if
    // that statement runs first, and the whole exec() throws (confirmed by
    // reproducing against a real pre-§9.1-schema database: "SqliteError: no
    // such column: source"), never reaching this upgrade at all. A brand-new
    // database never surfaces this, because CREATE TABLE IF NOT EXISTS above
    // already includes `source` from day one, which is exactly how the first
    // version of this ordering passed every test here and still broke every
    // real, already-deployed database.
    const hasSourceColumn = (this.#database.prepare("SELECT 1 FROM pragma_table_info('observability_events') WHERE name = 'source'").get()) !== undefined;
    if (!hasSourceColumn) {
      this.#database.exec("ALTER TABLE observability_events ADD COLUMN source TEXT;");
    }
    // Only safe to create now that `source` is guaranteed to exist on both a
    // brand-new table and an upgraded legacy one. Serves REFRESH_SOURCE_
    // STATE_QUERY's WHERE component = ? AND source = ? ORDER BY occurred_at
    // DESC LIMIT 1 (PLAN_UI_FIX_2 §9.1) as a SEARCH.
    this.#database.exec("CREATE INDEX IF NOT EXISTS observability_events_source_recent ON observability_events(component, source, occurred_at DESC);");
    // Same defensive-ALTER pattern for `metric`/`failure_kind`, added in
    // PLAN_UI_FIX_2 §12.4 so a failed event's cause (which of our metrics,
    // and why) can be rendered on the status panel. Neither column is
    // referenced by any index, so — unlike `source` above — there is no
    // ordering hazard here; this only has to run before recordEvent()'s
    // INSERT and listEvents()' SELECT, both of which are declared below.
    const hasMetricColumn = (this.#database.prepare("SELECT 1 FROM pragma_table_info('observability_events') WHERE name = 'metric'").get()) !== undefined;
    if (!hasMetricColumn) {
      this.#database.exec("ALTER TABLE observability_events ADD COLUMN metric TEXT;");
    }
    const hasFailureKindColumn = (this.#database.prepare("SELECT 1 FROM pragma_table_info('observability_events') WHERE name = 'failure_kind'").get()) !== undefined;
    if (!hasFailureKindColumn) {
      this.#database.exec("ALTER TABLE observability_events ADD COLUMN failure_kind TEXT;");
    }
  }

  recordEvent(event: ObservabilityEvent): void {
    const safe = observabilityEventSchema.parse(event);
    this.#database.transaction(() => {
      this.#database.prepare("INSERT INTO observability_events (occurred_at, component, event, outcome, safe_error_code, source, metric, failure_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(safe.occurred_at, safe.component, safe.event, safe.outcome, safe.safe_error_code, safe.source, safe.metric, safe.failure_kind);
      this.setComponentState(safe.component, safe.outcome === "success" ? "ok" : safe.outcome === "degraded" ? "degraded" : "unavailable", safe.occurred_at, safe.safe_error_code);
      this.prune(safe.occurred_at);
    })();
  }

  recordDuration(input: { occurredAt: string; component: Component; outcome: Outcome; durationMs: number }): void {
    if (!Number.isFinite(input.durationMs) || input.durationMs < 0 || input.durationMs > 60_000) return;
    const minute = `${input.occurredAt.slice(0, 16)}:00.000Z`;
    const duration = Math.round(input.durationMs);
    this.#database.transaction(() => {
      this.#database.prepare(`
        INSERT INTO observability_minute_buckets (minute, component, count, failure_count, p95_ms)
        VALUES (?, ?, 1, ?, NULL)
        ON CONFLICT(minute, component) DO UPDATE SET count = count + 1,
          failure_count = failure_count + excluded.failure_count
      `).run(minute, input.component, input.outcome === "failure" ? 1 : 0);
      // Exact integer-duration histogram: p95 is not a mislabeled maximum.
      this.#database.prepare(`
        INSERT INTO observability_duration_histogram (minute, component, duration_ms, count) VALUES (?, ?, ?, 1)
        ON CONFLICT(minute, component, duration_ms) DO UPDATE SET count = count + 1
      `).run(minute, input.component, duration);
      const total = (this.#database.prepare("SELECT SUM(count) AS total FROM observability_duration_histogram WHERE minute = ? AND component = ?").get(minute, input.component) as { total: number }).total;
      const threshold = Math.ceil(total * 0.95);
      const rows = this.#database.prepare("SELECT duration_ms, count FROM observability_duration_histogram WHERE minute = ? AND component = ? ORDER BY duration_ms ASC").all(minute, input.component) as Array<{ duration_ms: number; count: number }>;
      let cumulative = 0;
      const p95 = rows.find((row) => (cumulative += row.count) >= threshold)?.duration_ms ?? duration;
      this.#database.prepare("UPDATE observability_minute_buckets SET p95_ms = ? WHERE minute = ? AND component = ?").run(p95, minute, input.component);
    })();
  }

  summary(generatedAt = new Date().toISOString()) {
    const components = (this.#database.prepare("SELECT component, status, observed_at, safe_error_code FROM observability_component_state ORDER BY component ASC").all() as ComponentRow[])
      .map((row) => ({ component: row.component, status: row.status, observed_at: row.observed_at, safe_error_code: row.safe_error_code }));
    // See SUMMARY_MINUTE_BUCKETS_QUERY above: a per-component LIMIT, not a
    // global one and not a window function, is the single definition of the
    // per-component budget rule. It must not be duplicated as a second JS
    // pass over a wider result set — that both drifts and defeats the point,
    // since the whole reason for this shape is that SQLite can stop each
    // branch's index seek after PER_COMPONENT_BUCKET_LIMIT rows instead of
    // reading the ~40k rows this table realistically holds between prunes
    // now that three more components are instrumented (PLAN_REFACTOR.MD
    // 1.4(c)) and the summary poll is unconditional per client (C3).
    const minuteBuckets = (this.#database.prepare(SUMMARY_MINUTE_BUCKETS_QUERY)
      .all(...summaryMinuteBucketsParams(ObservabilityRepository.PER_COMPONENT_BUCKET_LIMIT)) as MinuteBucketRow[])
      .map((row) => ({ minute: row.minute, component: row.component, count: row.count, failure_count: row.failure_count, p95_ms: row.p95_ms }));
    // See REFRESH_SOURCE_STATE_QUERY above (PLAN_UI_FIX_2 §9.1, §12.8): the
    // most recent refresh-outcome event per source, kept separate from the
    // component-level `components` above so a solar-guard rejection
    // attributed to xiaomi_home cannot fold into state_grid's severity, and
    // vice versa.
    const refreshSources = (this.#database.prepare(REFRESH_SOURCE_STATE_QUERY).all(...refreshSourceStateParams()) as SourceStateRow[])
      .map((row) => ({
        source: row.source,
        status: (row.outcome === "success" ? "ok" : row.outcome === "degraded" ? "degraded" : "unavailable") as "ok" | "degraded" | "unavailable",
        observed_at: row.occurred_at,
        safe_error_code: row.safe_error_code,
      }));
    return observabilitySummarySchema.parse({ schema_version: "1.0", generated_at: generatedAt, components, minute_buckets: minuteBuckets, refresh_sources: refreshSources });
  }

  // Per-component budgeted, not a flat `ORDER BY occurred_at DESC LIMIT N`
  // (PLAN_UI_FIX_2 §9.2 — see RECENT_EVENTS_QUERY above for why: a global
  // limit lets a chatty component evict a quiet one's history within
  // minutes). Same non-duplication rule as summary()'s minute-bucket read:
  // the per-component budget is defined once, in SQL.
  listEvents(limitPerComponent = ObservabilityRepository.PER_COMPONENT_EVENT_LIMIT): ObservabilityEvent[] {
    return (this.#database.prepare(RECENT_EVENTS_QUERY)
      .all(...recentEventsParams(limitPerComponent)) as EventRow[])
      .map((row) => observabilityEventSchema.parse({ occurred_at: row.occurred_at, component: row.component, event: row.event, outcome: row.outcome, safe_error_code: row.safe_error_code, source: row.source, metric: row.metric, failure_kind: row.failure_kind }));
  }

  close(): void { this.#database.close(); }

  private setComponentState(component: Component, status: "ok" | "degraded" | "unavailable", observedAt: string, safeErrorCode: string | null): void {
    this.#database.prepare(`
      INSERT INTO observability_component_state (component, status, observed_at, safe_error_code) VALUES (?, ?, ?, ?)
      ON CONFLICT(component) DO UPDATE SET status = excluded.status, observed_at = excluded.observed_at, safe_error_code = excluded.safe_error_code
    `).run(component, status, observedAt, safeErrorCode);
  }

  private prune(now: string): void {
    const nowMs = new Date(now).getTime();
    if (!Number.isFinite(nowMs) || nowMs - this.#lastPruneAt < 10 * 60_000) return;
    this.#lastPruneAt = nowMs;
    const eventCutoff = new Date(nowMs - 72 * 60 * 60_000).toISOString();
    const minuteCutoff = new Date(nowMs - 7 * 24 * 60 * 60_000).toISOString();
    this.#database.prepare("DELETE FROM observability_events WHERE occurred_at < ?").run(eventCutoff);
    this.#database.prepare("DELETE FROM observability_events WHERE id IN (SELECT id FROM observability_events ORDER BY id DESC LIMIT -1 OFFSET 10000)").run();
    this.#database.prepare("DELETE FROM observability_minute_buckets WHERE minute < ?").run(minuteCutoff);
    this.#database.prepare("DELETE FROM observability_minute_buckets WHERE rowid IN (SELECT rowid FROM observability_minute_buckets ORDER BY minute DESC LIMIT -1 OFFSET 50000)").run();
    this.#database.prepare("DELETE FROM observability_duration_histogram WHERE minute < ?").run(minuteCutoff);
  }
}
