import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { StreamEventRepository } from "@/server/db/repositories/stream-event-repository";
import { EventBroker } from "@/server/events/event-broker";
import { loadEntityMap } from "@/server/config/entity-map";
import { HomeAssistantRealtimeCollector } from "@/server/home-assistant/realtime-collector";
import { RealtimeIngestionService } from "@/server/ingestion/realtime-ingestion";
import { getServerEnvironment } from "@/server/env";
import { ObservabilityRepository, RECENT_EVENTS_QUERY, SUMMARY_MINUTE_BUCKETS_QUERY, recentEventsParams, summaryMinuteBucketsParams } from "@/server/observability/observability-repository";
import { getObservabilityRepository, shutdownObservabilityRepository } from "@/server/observability";
import { GET as observabilitySummaryGet } from "@/app/api/v1/observability/summary/route";
import { refreshEnergyData } from "@/server/services/refresh-energy-data";

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };

afterEach(async () => {
  shutdownObservabilityRepository();
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

async function realTemporaryStorage(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  process.env.DASHBOARD_DB_PATH = join(directory, "energy.db");
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_OBSERVABILITY_DB_PATH = join(directory, "observability.db");
  process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3197";
  return directory;
}

describe("real recordDuration instrumentation for the three components that never wrote minute_buckets (PLAN_REFACTOR.MD 1.4/4.1)", () => {
  it("records a real sse duration on every real EventBroker publish and heartbeat", async () => {
    const directory = await realTemporaryStorage("home-energy-sse-instrumentation-");
    const database = createDatabase(join(directory, "energy.db"));
    migrateDatabase(database, join(process.cwd(), "migrations"));
    try {
      const broker = new EventBroker(new StreamEventRepository(database), { epoch: "instrumentation-test", releaseId: "test", snapshot: () => null, heartbeatMs: 15_000 });
      const stream = await broker.open();
      const reader = stream.getReader();
      await reader.read(); // opening frame (hello + snapshot)
      broker.publish("measurement.updated", {
        source: "xiaomi_home", metric: "solar_power_now", value_integer: 1, unit: "w",
        source_updated_at: "2026-08-31T00:00:00.000Z", observed_at: "2026-08-31T00:00:00.000Z",
      });
      await reader.read();
      await reader.cancel();

      const summary = getObservabilityRepository().summary();
      const sseBuckets = summary.minute_buckets.filter((bucket) => bucket.component === "sse");
      expect(sseBuckets.length).toBeGreaterThan(0);
      expect(sseBuckets[0]?.count).toBeGreaterThan(0);
    } finally {
      database.close();
    }
  });

  it("records a real ha_websocket duration when the real collector's connection attempt genuinely fails", async () => {
    await realTemporaryStorage("home-energy-ws-instrumentation-");
    process.env.REALTIME_ENABLED = "1";
    // A real, guaranteed-refused local port. This is a genuine TCP connection
    // attempt over the real home-assistant-js-websocket client, not a mock.
    process.env.HA_BASE_URL = "http://127.0.0.1:1";
    process.env.HA_TOKEN = "not-a-real-token-local-refused-connection-probe";
    const environment = getServerEnvironment();
    const database = createDatabase(environment.DASHBOARD_DB_PATH);
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    try {
      const broker = new EventBroker(new StreamEventRepository(database), { epoch: "ws-instrumentation", releaseId: "test", snapshot: () => null });
      const ingestion = new RealtimeIngestionService(loadEntityMap(environment.DASHBOARD_ENTITY_MAP_PATH), environment.DASHBOARD_DB_PATH, environment.DASHBOARD_MIGRATIONS_DIR, broker);
      const collector = new HomeAssistantRealtimeCollector(environment, ingestion, broker);
      collector.start();
      const deadline = Date.now() + 10_000;
      while (collector.status !== "reconnecting" && collector.status !== "blocked" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await collector.stop();

      const summary = getObservabilityRepository().summary();
      const wsBuckets = summary.minute_buckets.filter((bucket) => bucket.component === "ha_websocket");
      expect(wsBuckets.length).toBeGreaterThan(0);
    } finally {
      database.close();
    }
  }, 15_000);

  it("records a real refresh duration when a real refresh attempt genuinely fails without configured HA credentials", async () => {
    await realTemporaryStorage("home-energy-refresh-instrumentation-");
    // Establish the precondition this test's name claims, rather than
    // inheriting it from whoever's shell happens to be running vitest. The
    // rest of the suite (tests/live/**, server-boundaries) requires real
    // HA_BASE_URL + HA_TOKEN_FILE to be exported, and with those exported
    // refreshEnergyData() stopped failing fast and instead made a real network
    // call to the household HA — the assertion then died on the 5s timeout
    // and left the temp SQLite handle open (EBUSY in afterEach). So there was
    // no single environment in which `pnpm test` was green: without
    // credentials ten other tests failed, with them this one did. afterEach
    // already restores the original process.env, so deleting here is scoped.
    delete process.env.HA_BASE_URL;
    delete process.env.HA_TOKEN_FILE;
    delete process.env.HA_TOKEN;
    await expect(refreshEnergyData()).rejects.toThrow();

    const summary = getObservabilityRepository().summary();
    const refreshBuckets = summary.minute_buckets.filter((bucket) => bucket.component === "refresh");
    expect(refreshBuckets.length).toBeGreaterThan(0);
    expect(refreshBuckets[0]?.failure_count).toBeGreaterThan(0);
  });

  it("real /api/v1/observability/summary minute_buckets covers at least api and ha_websocket after real instrumented activity", async () => {
    await realTemporaryStorage("home-energy-summary-coverage-");
    getObservabilityRepository().recordDuration({ occurredAt: new Date().toISOString(), component: "ha_websocket", outcome: "success", durationMs: 5 });
    // The route wrapper (withPublicRequestContext) records this request's own
    // "api" duration only after its response body is already built, so the
    // first real call's own contribution only becomes visible in the next
    // real call's response — both go through the actual route handler.
    await observabilitySummaryGet();
    const response = await observabilitySummaryGet();
    expect(response.status).toBe(200);
    const body = await response.json() as { minute_buckets: Array<{ component: string }> };
    const components = new Set(body.minute_buckets.map((bucket) => bucket.component));
    expect(components.has("ha_websocket")).toBe(true);
    expect(components.has("api")).toBe(true);
  });
});

describe("observability_minute_buckets stays budgeted per component through the real repository (PLAN_REFACTOR.MD 4.1/C2)", () => {
  it("does not let a chatty component starve a quiet one out of the real summary()", async () => {
    const directory = await mkdtemp(join(tmpdir(), "home-energy-observability-budget-"));
    temporaryDirectories.push(directory);
    const repository = new ObservabilityRepository(join(directory, "observability.db"));
    try {
      const start = Date.parse("2026-08-01T00:00:00.000Z");
      for (let minute = 0; minute < 300; minute += 1) {
        repository.recordDuration({ occurredAt: new Date(start + minute * 60_000).toISOString(), component: "api", outcome: "success", durationMs: 10 });
      }
      for (let minute = 0; minute < 5; minute += 1) {
        repository.recordDuration({ occurredAt: new Date(start + minute * 60_000).toISOString(), component: "ha_websocket", outcome: "success", durationMs: 20 });
      }
      const summary = repository.summary(new Date(start + 300 * 60_000).toISOString());
      const apiBuckets = summary.minute_buckets.filter((bucket) => bucket.component === "api");
      const wsBuckets = summary.minute_buckets.filter((bucket) => bucket.component === "ha_websocket");
      expect(wsBuckets).toHaveLength(5);
      expect(apiBuckets.length).toBeGreaterThan(0);
    } finally {
      repository.close();
    }
  });

  // Real regression test for the coordinator-confirmed C2 defect: summary()
  // used to fetch the *entire* observability_minute_buckets table into JS
  // (ORDER BY minute DESC, component ASC with no LIMIT) and budget it there
  // in a second JS pass. With three more components now instrumented
  // (PLAN_REFACTOR.MD 1.4(c)) and the summary poll unconditional (C3), that
  // table realistically holds ~40k rows and this read fires every 30s per
  // connected client — a 100x+ per-poll amplification versus the pre-C2
  // 240-rows-on-demand cost.
  //
  // The rule now has exactly one definition, in SQL: a per-component
  // `WHERE component = ? ORDER BY minute DESC LIMIT ?` branch per entry in
  // the component enum, UNION ALL'd together (SUMMARY_MINUTE_BUCKETS_QUERY
  // in observability-repository.ts). Each branch's own index seek can
  // terminate after its own LIMIT is satisfied — real cost tracks rows
  // *returned*, not rows in the table. A single query computed once over the
  // whole partition (e.g. a ROW_NUMBER() OVER (PARTITION BY component ...)
  // window function, tried and rejected here) cannot do this: the window
  // function has to be evaluated for every row before an outer WHERE on its
  // result can discard any of it, so it still scans the entire table. This
  // seeds five components — four deliberately well over the per-component
  // budget, one deliberately quiet — through the real public
  // recordDuration() API against a real temporary SQLite database, then
  // proves both halves of the guarantee: the quiet component keeps its full
  // available history, and the query does bounded work rather than full-
  // table work to get there.
  it("bounds the real summary() read to a small multiple of the per-component budget instead of the whole table (C2 regression)", async () => {
    const directory = await mkdtemp(join(tmpdir(), "home-energy-observability-budget-scan-"));
    temporaryDirectories.push(directory);
    const repository = new ObservabilityRepository(join(directory, "observability.db"));
    try {
      const start = Date.parse("2026-08-01T00:00:00.000Z");
      const busyComponents = ["api", "database", "refresh", "observability"] as const;
      const busyMinutes = ObservabilityRepository.PER_COMPONENT_BUCKET_LIMIT + 60; // well over budget
      const quietMinutes = 9; // well under budget — must not be starved
      let totalSeeded = 0;
      for (const component of busyComponents) {
        for (let minute = 0; minute < busyMinutes; minute += 1) {
          repository.recordDuration({ occurredAt: new Date(start + minute * 60_000).toISOString(), component, outcome: "success", durationMs: 10 });
          totalSeeded += 1;
        }
      }
      for (let minute = 0; minute < quietMinutes; minute += 1) {
        repository.recordDuration({ occurredAt: new Date(start + minute * 60_000).toISOString(), component: "sse", outcome: "success", durationMs: 20 });
        totalSeeded += 1;
      }
      expect(totalSeeded).toBeGreaterThan(busyComponents.length * ObservabilityRepository.PER_COMPONENT_BUCKET_LIMIT);

      const summary = repository.summary(new Date(start + busyMinutes * 60_000).toISOString());
      const quietBuckets = summary.minute_buckets.filter((bucket) => bucket.component === "sse");
      // The quiet component keeps every one of its available rows — the
      // whole point of C2 (not re-broken by the C2-regression SQL rewrite).
      expect(quietBuckets).toHaveLength(quietMinutes);
      for (const component of busyComponents) {
        const rows = summary.minute_buckets.filter((bucket) => bucket.component === component);
        expect(rows).toHaveLength(ObservabilityRepository.PER_COMPONENT_BUCKET_LIMIT);
      }
      // The real regression: the query must not return (close to) the whole
      // table. Total available rows across all components comfortably
      // exceeds the per-component-budgeted result; assert the response stays
      // bounded to what the budget actually allows, not everything seeded.
      const maxPossibleBudgetedRows = (busyComponents.length + 1) * ObservabilityRepository.PER_COMPONENT_BUCKET_LIMIT;
      expect(summary.minute_buckets.length).toBeLessThanOrEqual(maxPossibleBudgetedRows);
      expect(summary.minute_buckets.length).toBeLessThan(totalSeeded);
      expect(summary.minute_buckets.length).toBe(busyComponents.length * ObservabilityRepository.PER_COMPONENT_BUCKET_LIMIT + quietMinutes);

      // The row-count assertions above would pass identically against every
      // shape tried for this query, including the two that were rejected for
      // doing full-table work: a bare unbounded SELECT, and a ROW_NUMBER()
      // OVER (PARTITION BY component ...) window function bounded by an
      // outer WHERE. Both of those return the exact same correctly-capped
      // *output* as the real fix — the actual regression is about internal
      // work done to produce that output, which only a query-plan check can
      // catch. It is not enough for that check to confirm the compound index
      // is merely *used*: a plan can read "SCAN ... USING INDEX
      // observability_buckets_component_recent" and still mean the index was
      // walked in full to avoid a sort, without avoiding the scan itself
      // (this is exactly what the ROW_NUMBER() shape did). The only plan
      // shape that proves bounded work is one where every step against the
      // base table is a SEARCH (an index seek that can terminate early) and
      // none is a SCAN of it. Open a second real connection to the same
      // on-disk database (the repository already closed nothing; WAL mode
      // allows concurrent readers) and run EXPLAIN QUERY PLAN against the
      // exact statement and exact parameter order summary() executes.
      const inspection = new Database(join(directory, "observability.db"), { readonly: true });
      try {
        const plan = inspection.prepare(`EXPLAIN QUERY PLAN ${SUMMARY_MINUTE_BUCKETS_QUERY}`)
          .all(...summaryMinuteBucketsParams(ObservabilityRepository.PER_COMPONENT_BUCKET_LIMIT)) as Array<{ detail: string }>;
        const planText = plan.map((step) => step.detail).join(" | ");
        expect(planText).toMatch(/SEARCH observability_minute_buckets/);
        expect(planText).not.toMatch(/SCAN observability_minute_buckets/);
      } finally {
        inspection.close();
      }
    } finally {
      repository.close();
    }
  }, 20_000);
});

describe("observability_events stays budgeted per component through the real repository (PLAN_UI_FIX_2 §9.2)", () => {
  // Real regression test for the production incident: a chatty `observability`
  // component (browser.metric, several rows per page load) evicted a quiet
  // `refresh` component (at most one row per refresh cycle) out of a single
  // flat `ORDER BY occurred_at DESC LIMIT N` events read within minutes —
  // production genuinely accumulated 14+ consecutive refresh.partial/degraded
  // rows over several hours, of which the old flat read could surface 0-1.
  // This seeds exactly that shape: 14 old, quiet refresh failures, followed by
  // 50 newer, noisy browser.metric rows (well over PER_COMPONENT_EVENT_LIMIT),
  // through the real public recordEvent() API against a real temporary
  // SQLite database, then proves both halves of the guarantee: the quiet
  // component's full run of failures survives, and the noisy component is
  // still capped rather than returned in full.
  it("does not let a chatty observability component starve a quiet refresh component out of the real listEvents() (starvation regression)", async () => {
    const directory = await mkdtemp(join(tmpdir(), "home-energy-observability-events-starvation-"));
    temporaryDirectories.push(directory);
    const repository = new ObservabilityRepository(join(directory, "observability.db"));
    try {
      const start = Date.parse("2026-08-01T00:00:00.000Z");
      const refreshFailures = 14; // matches the real production streak that motivated this fix
      const noisyBrowserEvents = 50; // comfortably over PER_COMPONENT_EVENT_LIMIT (30)
      for (let minute = 0; minute < refreshFailures; minute += 1) {
        repository.recordEvent({
          occurred_at: new Date(start + minute * 60_000).toISOString(),
          component: "refresh", event: "refresh.partial", outcome: "degraded",
          safe_error_code: "upstream_unavailable", source: "state_grid",
          metric: "grid_energy_daily", failure_kind: "unavailable",
        });
      }
      // Strictly newer than every refresh failure above, so a flat
      // `ORDER BY occurred_at DESC LIMIT N` read (for any N <
      // refreshFailures + noisyBrowserEvents) would return only these and
      // none of the older refresh rows -- the exact starvation shape.
      for (let minute = 0; minute < noisyBrowserEvents; minute += 1) {
        repository.recordEvent({
          occurred_at: new Date(start + (refreshFailures + minute) * 60_000).toISOString(),
          component: "observability", event: "browser.metric", outcome: "success",
          safe_error_code: null, source: null, metric: null, failure_kind: null,
        });
      }

      const events = repository.listEvents();
      const refreshEvents = events.filter((event) => event.component === "refresh");
      const browserEvents = events.filter((event) => event.component === "observability");
      // The real regression: every one of the 14 quiet refresh failures must
      // still be reachable -- this is the exact "UI saw 0-1" production bug.
      expect(refreshEvents).toHaveLength(refreshFailures);
      // The noisy component is still bounded by the per-component budget, not
      // returned in full -- the fix must not simply raise a single global
      // limit high enough to fit both, which would not scale.
      expect(browserEvents).toHaveLength(ObservabilityRepository.PER_COMPONENT_EVENT_LIMIT);
      expect(events.length).toBeLessThan(refreshFailures + noisyBrowserEvents);

      // Same query-plan discipline as SUMMARY_MINUTE_BUCKETS_QUERY above: the
      // per-component budget must be enforced by SQLite terminating each
      // branch's own index seek early, not by reading the whole table and
      // budgeting it in a second JS pass.
      const inspection = new Database(join(directory, "observability.db"), { readonly: true });
      try {
        const plan = inspection.prepare(`EXPLAIN QUERY PLAN ${RECENT_EVENTS_QUERY}`)
          .all(...recentEventsParams(ObservabilityRepository.PER_COMPONENT_EVENT_LIMIT)) as Array<{ detail: string }>;
        const planText = plan.map((step) => step.detail).join(" | ");
        expect(planText).toMatch(/SEARCH observability_events/);
        expect(planText).not.toMatch(/SCAN observability_events/);
      } finally {
        inspection.close();
      }
    } finally {
      repository.close();
    }
  });
});

describe("ObservabilityRepository opens a real pre-§9.1 database without crashing (PLAN_UI_FIX_2 §6.4(c))", () => {
  // Regression test for a defect the team lead reproduced against a real
  // legacy-schema database, not a fresh fixture: the constructor's schema
  // exec() created `observability_events_source_recent` (an index over the
  // `source` column) *before* the PRAGMA-guarded `ALTER TABLE ... ADD COLUMN
  // source` ran. A brand-new database never exposes this -- CREATE TABLE IF
  // NOT EXISTS already includes `source` from day one there -- but any
  // already-deployed database (built before PLAN_UI_FIX_2 §9.1 added the
  // column) hits the index statement against a table that genuinely has no
  // `source` column yet, and the whole exec() throws before the ALTER TABLE
  // that would have fixed it ever runs. This is the exact failure mode the
  // PRAGMA-check fix (added earlier this session) was supposed to close, and
  // did not, because the fix ran after the statement that needed it.
  it("constructs cleanly against a legacy observability_events table, migrates it in place, and both old and new rows round-trip", async () => {
    const directory = await mkdtemp(join(tmpdir(), "home-energy-observability-legacy-schema-"));
    temporaryDirectories.push(directory);
    const dbPath = join(directory, "observability.db");

    // Hand-build the exact pre-§9.1 schema: no `source` column at all, the
    // real shape any already-running production database has on disk today.
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE observability_events (
        id INTEGER PRIMARY KEY, occurred_at TEXT NOT NULL, component TEXT NOT NULL, event TEXT NOT NULL,
        outcome TEXT NOT NULL, safe_error_code TEXT
      );
    `);
    legacy.prepare("INSERT INTO observability_events (occurred_at, component, event, outcome, safe_error_code) VALUES (?, ?, ?, ?, ?)")
      .run("2026-08-01T00:00:00.000Z", "refresh", "refresh.partial", "degraded", "upstream_unavailable");
    legacy.close();

    // The real constructor, against the real on-disk legacy file -- must not
    // throw. (Before the fix: SqliteError: no such column: source.)
    const repository = new ObservabilityRepository(dbPath);
    try {
      const events = repository.listEvents();
      const legacyEvent = events.find((event) => event.occurred_at === "2026-08-01T00:00:00.000Z");
      // The pre-existing row survives the upgrade and reads back with a real
      // `source: null` (the column now exists but this row predates it),
      // never a crash and never a fabricated source.
      expect(legacyEvent).toMatchObject({ component: "refresh", outcome: "degraded", source: null });

      repository.recordEvent({ occurred_at: "2026-08-02T00:00:00.000Z", component: "refresh", event: "refresh.partial", outcome: "degraded", safe_error_code: "upstream_unavailable", source: "state_grid", metric: "grid_energy_daily", failure_kind: "unavailable" });
      const eventsAfterUpgrade = repository.listEvents();
      const newEvent = eventsAfterUpgrade.find((event) => event.occurred_at === "2026-08-02T00:00:00.000Z");
      expect(newEvent).toMatchObject({ source: "state_grid" });
    } finally {
      repository.close();
    }
  });
});

describe("ObservabilityRepository opens a real pre-§12.4 database without crashing (PLAN_UI_FIX_2 §12.4)", () => {
  // Same hazard as the pre-§9.1 test above, one schema version later: `metric`
  // and `failure_kind` did not exist on any database built before PLAN_UI_
  // FIX_2 §12.4 added them so the status panel can render *why* a failure
  // happened. This hand-builds the exact pre-§12.4 shape (has `source`,
  // still no `metric`/`failure_kind`) -- a real already-deployed database as
  // of this repo's previous release -- and confirms the constructor's
  // defensive ALTERs bring it up to date without throwing, and that a
  // pre-existing row survives with real nulls rather than fabricated values.
  it("constructs cleanly against a legacy observability_events table lacking metric/failure_kind, migrates it in place, and both old and new rows round-trip", async () => {
    const directory = await mkdtemp(join(tmpdir(), "home-energy-observability-pre-12-4-schema-"));
    temporaryDirectories.push(directory);
    const dbPath = join(directory, "observability.db");

    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE observability_events (
        id INTEGER PRIMARY KEY, occurred_at TEXT NOT NULL, component TEXT NOT NULL, event TEXT NOT NULL,
        outcome TEXT NOT NULL, safe_error_code TEXT, source TEXT
      );
    `);
    legacy.prepare("INSERT INTO observability_events (occurred_at, component, event, outcome, safe_error_code, source) VALUES (?, ?, ?, ?, ?, ?)")
      .run("2026-08-15T00:00:00.000Z", "refresh", "refresh.partial", "degraded", "upstream_unavailable", "state_grid");
    legacy.close();

    // Must not throw. (Before the fix: SqliteError: no such column: metric,
    // or no such column: failure_kind, on any database created before this
    // release.)
    const repository = new ObservabilityRepository(dbPath);
    try {
      const events = repository.listEvents();
      const legacyEvent = events.find((event) => event.occurred_at === "2026-08-15T00:00:00.000Z");
      expect(legacyEvent).toMatchObject({ component: "refresh", outcome: "degraded", source: "state_grid", metric: null, failure_kind: null });

      repository.recordEvent({ occurred_at: "2026-08-16T00:00:00.000Z", component: "refresh", event: "refresh.partial", outcome: "degraded", safe_error_code: "invalid_measurement", source: "xiaomi_home", metric: "solar_daily_guard", failure_kind: "invalid" });
      const eventsAfterUpgrade = repository.listEvents();
      const newEvent = eventsAfterUpgrade.find((event) => event.occurred_at === "2026-08-16T00:00:00.000Z");
      expect(newEvent).toMatchObject({ metric: "solar_daily_guard", failure_kind: "invalid" });
    } finally {
      repository.close();
    }
  });
});
