import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DashboardSnapshot } from "@/contracts/dashboard";
import { shanghaiDateForInstant } from "@/domain/time";
import { readCachedDashboardSnapshot } from "@/server/services/get-dashboard-snapshot";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import { shutdownDashboardRuntime } from "@/server/runtime/dashboard-runtime";
import { shutdownObservabilityRepository } from "@/server/observability";
import { createDatabaseWithLegacyRetiredSolarRows } from "../support/legacy-retired-solar-fixture";

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };

afterEach(async () => {
  await shutdownDashboardRuntime();
  shutdownObservabilityRepository();
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

/**
 * The actual exported `GET` in app/api/v1/dashboard/route.ts cannot be invoked
 * as a plain function here: it calls Next.js's `connection()`, which throws
 * ("called outside a request scope") unless it runs inside Next's own
 * app-render request machinery — confirmed by actually calling it in this
 * suite (`connection was called outside a request scope`, work-unit-async-
 * storage.external.js). That real route, exercised through a real HTTP
 * request against a real running server, is covered at the black-box altitude
 * by tests/e2e/solar-calendar-missing.spec.ts instead.
 *
 * This test covers the layer directly below the Next.js wrapper:
 * readCachedDashboardSnapshot(), the exact function app/api/v1/dashboard's GET
 * calls to build the response body. It resolves configuration from the same
 * environment variables, opens and migrates a real SQLite database seeded
 * with the real historical defect (the retired power_consumption_p_11_1 rows
 * from before commit 6ed9cc2), and merges in real sync-run status — the only
 * things it skips are ETag/304 negotiation and the background-refresh trigger,
 * which are Next-request concerns rather than dashboard-data concerns.
 */
describe("dashboard route JSON contract (real service the route handler calls)", () => {
  it("never serves an observed status with a zero/null kWh reading for a date the retired entity fabricated", async () => {
    const { database, path } = await createDatabaseWithLegacyRetiredSolarRows(temporaryDirectories);
    const now = new Date();
    const nowIso = now.toISOString();
    const today = shanghaiDateForInstant(now);
    const repository = new EnergyRepository(database);
    // A real, correctly mapped reading for "today" so the window has an
    // authoritative earliest-measurement boundary to compare the retired
    // dates against, and so freshness reads "ok" without triggering a
    // background refresh against real Home Assistant.
    repository.upsertDaily([
      {
        source: "xiaomi_home", subjectId: "home-main", metric: "solar_energy_daily",
        sourceEntityId: "sensor.example_xiaomi_miot_energy_today", date: today, valueWh: 10_570,
        chargeCents: null, chargeQuality: "missing", sourceUpdatedAt: nowIso, collectedAt: nowIso, quality: "ok",
      },
    ]);
    repository.upsertLatest([
      {
        source: "state_grid", subjectId: "home-main", metric: "grid_energy_month_current",
        sourceEntityId: "sensor.example_state_grid_current_month_usage", valueInteger: 12_340, unit: "wh",
        sourceUpdatedAt: nowIso, collectedAt: nowIso, quality: "ok",
      },
      {
        source: "xiaomi_home", subjectId: "home-main", metric: "solar_power_now",
        sourceEntityId: "sensor.example_xiaomi_home_electric_power", valueInteger: 420, unit: "w",
        sourceUpdatedAt: nowIso, collectedAt: nowIso, quality: "ok",
      },
      {
        source: "xiaomi_home", subjectId: "home-main", metric: "solar_energy_today",
        sourceEntityId: "sensor.example_xiaomi_miot_energy_today", valueInteger: 10_570, unit: "wh",
        sourceUpdatedAt: nowIso, collectedAt: nowIso, quality: "ok",
      },
      {
        source: "xiaomi_home", subjectId: "home-main", metric: "solar_energy_month",
        sourceEntityId: "sensor.example_xiaomi_miot_energy_month", valueInteger: 120_000, unit: "wh",
        sourceUpdatedAt: nowIso, collectedAt: nowIso, quality: "ok",
      },
    ]);
    database.close();

    process.env.DASHBOARD_DB_PATH = path;
    const observabilityDirectory = await mkdtemp(join(tmpdir(), "home-energy-route-observability-"));
    temporaryDirectories.push(observabilityDirectory);
    process.env.DASHBOARD_OBSERVABILITY_DB_PATH = join(observabilityDirectory, "observability.db");
    process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
    process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
    process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3198";
    process.env.REALTIME_ENABLED = "0";
    process.env.DASHBOARD_RELEASE_ID = "solar-daily-route-contract-test";

    const snapshot: DashboardSnapshot = JSON.parse(JSON.stringify(readCachedDashboardSnapshot()));

    // Freshness reading "ok" confirms this ran the real success path, not a
    // degraded fallback.
    expect(snapshot.freshness.xiaomi_home.status).toBe("ok");

    const window = snapshot.calendar!.solar_daily_window;
    const august30 = window.cells.find((cell) => cell.date === "2026-08-30");
    const august31 = window.cells.find((cell) => cell.date === "2026-08-31");
    // Package A widened this to a full-history window starting at the first
    // month holding a genuine measurement. The retired rows are filtered out
    // before the window is built, so the retired dates are absent entirely
    // rather than present-but-empty. Absence and "missing" both satisfy the
    // contract; only a fabricated observed value would violate it, which the
    // two span-independent assertions below catch either way.
    expect(august30).toBeUndefined();
    expect(august31).toBeUndefined();

    // The general contract, independent of which specific dates the
    // window happens to cover on the day this test runs: no cell may claim an
    // observed reading of zero or null kWh anywhere in the solar window.
    expect(window.cells.some((cell) => cell.status === "observed" && (cell.kwh === "0" || cell.kwh === null))).toBe(false);
    expect(snapshot.series.solar_daily.some((row) => row.date === "2026-08-30" || row.date === "2026-08-31")).toBe(false);
  });
});
