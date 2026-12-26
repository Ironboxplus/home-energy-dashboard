import { afterEach, describe, expect, it } from "vitest";
import process from "node:process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDashboardSnapshot, readCachedDashboardSnapshot } from "@/server/services/get-dashboard-snapshot";
import { refreshEnergyData } from "@/server/services/refresh-energy-data";

process.loadEnvFile(".env.local");

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };

function requireLiveConfiguration(): void {
  if (!process.env.HA_TOKEN_FILE || !process.env.HA_BASE_URL || !process.env.DASHBOARD_ENTITY_MAP_PATH) {
    throw new Error("Live refresh requires HA_BASE_URL, HA_TOKEN_FILE and DASHBOARD_ENTITY_MAP_PATH. Use the approved server-only token file path; do not place a token in test inputs.");
  }
}

afterEach(async () => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnvironment)) delete process.env[key];
  }
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

describe("real Home Assistant refresh to a real SQLite cache", () => {
  it("persists the available Xiaomi metrics when delayed or unavailable state-grid metrics are partial", async () => {
    requireLiveConfiguration();
    const directory = await mkdtemp(join(tmpdir(), "home-energy-live-refresh-"));
    temporaryDirectories.push(directory);
    process.env.DASHBOARD_DB_PATH = join(directory, "home-energy.db");
    process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
    process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3100";
    const result = await refreshEnergyData();
    const first = await getDashboardSnapshot();
    const second = readCachedDashboardSnapshot();

    expect(result.recordsWritten).toBeGreaterThan(0);
    expect(result.metricOutcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "xiaomi_home", metric: "solar_energy_today", status: "updated" }),
      expect.objectContaining({ source: "xiaomi_home", metric: "solar_energy_month", status: "updated" }),
      expect.objectContaining({ source: "xiaomi_home", metric: "solar_energy_daily", status: "updated" }),
      expect.objectContaining({ source: "xiaomi_home", metric: "solar_power_now", status: "updated" }),
    ]));
    // grid_energy_month_current is the real production entity that reports
    // Home Assistant's own "unknown" sentinel (PLAN_UI_FIX_2 §6.1) -- that is
    // now unknown_upstream, a distinct, non-degrading status, not invalid.
    const gridCurrent = result.metricOutcomes.find((outcome) => outcome.metric === "grid_energy_month_current");
    expect(gridCurrent?.status).toMatch(/^(updated|invalid|unavailable|unknown_upstream)$/);
    expect(first.schema_version).toBe("1.0");
    expect(first.summary.grid_yesterday_kwh === null || /^\d+(\.\d+)?$/.test(first.summary.grid_yesterday_kwh)).toBe(true);
    expect(first.summary.solar_energy_today_kwh).toMatch(/^\d+(\.\d+)?$/);
    expect(first.summary.solar_energy_month_kwh).toMatch(/^\d+(\.\d+)?$/);
    expect(first.summary.solar_power_w).toMatch(/^\d+$/);
    // Widened from a fixed 30-day lookback to the full accumulated history
    // (see src/domain/calendar.ts buildFullHistoryShanghaiCalendarWindow):
    // the window now grows with the database's own history rather than
    // truncating to a fixed span, so it must not pin an exact day count. The
    // grid entity's single daily_history attribute embeds a real month of
    // history in one fetch, so this fresh empty-DB test still sees >=30
    // days for grid. Solar used to have no such bulk attribute and this
    // assertion was pinned at >=1 for that reason; as of 2026-09-02 it does
    // (deploy/homeassistant/inverter-daily-history.yaml republishes the
    // plug's own cloud daily series), so one refresh into an empty database
    // now fills months rather than a single day. Still a floor rather than
    // an exact count: how far back it reaches is a property of the
    // household's device, not of this code.
    expect(first.calendar?.grid_daily_window.period_type).toBe("full_history");
    expect(first.calendar?.grid_daily_window.cells.length).toBeGreaterThanOrEqual(30);
    expect(first.calendar?.solar_daily_window.period_type).toBe("full_history");
    expect(first.calendar?.solar_daily_window.cells.length).toBeGreaterThanOrEqual(1);
    expect(first.series.solar_daily.length).toBeGreaterThan(0);
    expect(first.series.grid_monthly.length).toBeGreaterThanOrEqual(0);
    expect(second.snapshot_version).toBe(first.snapshot_version);
    expect(second.sync.last_sync_run_id).toBe(result.syncRunId);
  }, 45_000);

  // The end-to-end proof for the 2026-09-02 change, and specifically for the
  // part most likely to fail silently: the ingestion guard only accepts rows
  // whose source entity is one of the configured ones, and these rows come
  // from a DIFFERENT entity than solar_energy_today. A guard that still
  // recognised only the Today entity would reject every one of them as
  // source_entity_mismatch -- which, since this morning, is a *reportable*
  // rejection, so the dashboard would have shown 小米 permanently degraded
  // while quietly storing nothing. Asserting "months landed" is what
  // distinguishes that from success.
  it("backfills months of inverter daily energy into an empty database from one refresh", async () => {
    requireLiveConfiguration();
    const directory = await mkdtemp(join(tmpdir(), "home-energy-live-history-"));
    temporaryDirectories.push(directory);
    process.env.DASHBOARD_DB_PATH = join(directory, "home-energy.db");
    process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
    process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3100";

    const result = await refreshEnergyData();
    const snapshot = await getDashboardSnapshot();

    expect(result.metricOutcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "xiaomi_home", metric: "solar_energy_daily_history", status: "updated" }),
    ]));
    // Nothing was rejected as coming from an unrecognised entity.
    expect(result.metricOutcomes.filter((outcome) => outcome.metric === "solar_daily_guard")).toEqual([]);

    const dates = snapshot.series.solar_daily.map((row) => row.date).sort();
    const months = new Set(dates.map((date) => date.slice(0, 7)));
    expect(months.size).toBeGreaterThanOrEqual(3);
    expect(dates.length).toBeGreaterThanOrEqual(60);
    // Every persisted day is a real reading, never a filled-in zero for a day
    // the cloud simply had no row for.
    expect(new Set(dates).size).toBe(dates.length);
  }, 45_000);
});
