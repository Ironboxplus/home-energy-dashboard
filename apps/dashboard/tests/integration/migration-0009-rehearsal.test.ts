import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readdir, rm, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, type SqliteDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { SolarForecastRepository } from "@/server/db/repositories/solar-forecast-repository";

// PLAN_UI_FIX_3 §9/§12: migration 0009 is purely additive (ALTER TABLE ADD
// COLUMN, every new column nullable, no rebuild) -- a much lower-risk shape
// than 0005's CHECK-constraint table-swap, which is why this rehearsal is
// leaner than migration-0005-rehearsal.test.ts rather than mirroring its full
// crash/drift matrix. What still needs proving on a *real* database, not
// just reasoned about: a database that already has real solar_forecast_hourly/
// daily rows from before this migration existed keeps every one of those rows
// and every pre-existing value verbatim, the new columns read back as NULL
// (never a fabricated 0) until a real refresh writes them, and a second
// migrateDatabase run is a no-op.

const projectMigrationsDir = join(process.cwd(), "migrations");
const temporaryDirectories: string[] = [];
const openDatabases: SqliteDatabase[] = [];

afterEach(async () => {
  for (const database of openDatabases.splice(0)) {
    try { database.close(); } catch { /* already closed by a mid-test reconnect */ }
  }
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

/** A migrations directory containing only 0001-0008 -- production's real shape immediately before this change. */
async function preWeatherMigrationsDirectory(): Promise<string> {
  const allFiles = (await readdir(projectMigrationsDir)).filter((file) => /^\d{4}_.+\.sql$/.test(file)).sort();
  const priorFiles = allFiles.filter((file) => file < "0009");
  const directory = await mkdtemp(join(tmpdir(), "home-energy-migration-0009-rehearsal-legacy-"));
  temporaryDirectories.push(directory);
  for (const file of priorFiles) await copyFile(join(projectMigrationsDir, file), join(directory, file));
  return directory;
}

describe("migration 0009 (solar forecast weather columns) rehearsed against a real pre-existing forecast cache", () => {
  it("adds every new column as NULL on real pre-existing rows, touches no existing value, and is a safe no-op on re-run", async () => {
    const legacyDir = await preWeatherMigrationsDirectory();
    const directory = await mkdtemp(join(tmpdir(), "home-energy-migration-0009-rehearsal-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "energy.db");

    // Stage 1: a real pre-0009 database with real forecast rows already in it
    // (the exact shape 0008 created -- irradiance only, no weather columns).
    const legacyProcess = createDatabase(path);
    migrateDatabase(legacyProcess, legacyDir);
    legacyProcess.prepare(`
      INSERT INTO solar_forecast_hourly (subject_id, hour_local, date, ghi, dni, gti, direct_radiation, diffuse_radiation, terrestrial_radiation, cloud_cover, fetched_at)
      VALUES ('home-main', '2026-09-01T12:00', '2026-09-01', 512.4, 301.2, 480.6, 300.1, 212.3, 900.7, 41.2, '2026-09-01T09:00:00.000Z')
    `).run();
    legacyProcess.prepare(`
      INSERT INTO solar_forecast_daily (subject_id, date, ghi_kwh_m2, hours_counted, cloud_cover_avg, radiation_sum_mj, sunshine_duration_s, daylight_duration_s, sunrise, sunset, fetched_at)
      VALUES ('home-main', '2026-09-01', 4.62, 24, 38.5, 16.6, 32400, 46800, '2026-09-01T05:52:00', '2026-09-01T18:14:00', '2026-09-01T09:00:00.000Z')
    `).run();
    legacyProcess.close();

    // Stage 2: reconnect and run the real, full migrations directory --
    // exactly what a production deploy does on restart.
    const database = createDatabase(path);
    openDatabases.push(database);
    expect(() => migrateDatabase(database, projectMigrationsDir)).not.toThrow();
    expect(database.pragma("integrity_check", { simple: true })).toBe("ok");

    const hourlyColumns = (database.prepare("PRAGMA table_info(solar_forecast_hourly)").all() as Array<{ name: string }>).map((c) => c.name);
    for (const column of ["weather_code", "temperature_c", "precipitation_mm", "precipitation_probability_pct", "wind_speed_kmh", "wind_gusts_kmh", "visibility_m", "relative_humidity_pct"]) {
      expect(hourlyColumns).toContain(column);
    }
    const dailyColumns = (database.prepare("PRAGMA table_info(solar_forecast_daily)").all() as Array<{ name: string }>).map((c) => c.name);
    for (const column of ["weather_code", "temperature_max_c", "temperature_min_c", "precipitation_sum_mm", "precipitation_probability_max_pct", "wind_speed_max_kmh", "wind_gusts_max_kmh", "wind_direction_dominant_deg", "uv_index_max"]) {
      expect(dailyColumns).toContain(column);
    }

    // The pre-existing row's original values are untouched, and every new
    // column reads back as a real NULL -- never a fabricated 0 -- because
    // this row predates the feature that would ever populate them.
    const hourlyRow = database.prepare("SELECT * FROM solar_forecast_hourly WHERE hour_local = '2026-09-01T12:00'").get() as Record<string, unknown>;
    expect(hourlyRow).toMatchObject({ ghi: 512.4, dni: 301.2, cloud_cover: 41.2, weather_code: null, temperature_c: null, precipitation_mm: null, visibility_m: null });
    const dailyRow = database.prepare("SELECT * FROM solar_forecast_daily WHERE date = '2026-09-01'").get() as Record<string, unknown>;
    expect(dailyRow).toMatchObject({ ghi_kwh_m2: 4.62, hours_counted: 24, sunrise: "2026-09-01T05:52:00", weather_code: null, temperature_max_c: null, wind_direction_dominant_deg: null, uv_index_max: null });

    // Row counts: purely additive, so exactly the two rows staged above, no more, no fewer.
    expect((database.prepare("SELECT COUNT(*) AS count FROM solar_forecast_hourly").get() as { count: number }).count).toBe(1);
    expect((database.prepare("SELECT COUNT(*) AS count FROM solar_forecast_daily").get() as { count: number }).count).toBe(1);

    // Re-run is a safe no-op (SQLite rejects a duplicate ALTER TABLE ADD
    // COLUMN, so this also proves schema_migrations correctly remembers 0009
    // ran and does not attempt to re-apply its SQL).
    const migrationCountBefore = (database.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get() as { count: number }).count;
    expect(() => migrateDatabase(database, projectMigrationsDir)).not.toThrow();
    const migrationCountAfter = (database.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get() as { count: number }).count;
    expect(migrationCountAfter).toBe(migrationCountBefore);

    // A real write through the widened repository, against this same
    // migrated-in-place database (not a freshly created one), persists and
    // reads back correctly -- the repository/migration widening actually
    // agree on column names/order, not just in a fresh-database test.
    const repository = new SolarForecastRepository(database);
    repository.replaceDaily([{
      subjectId: "home-main", date: "2026-09-02", ghiKwhM2: 4.9, hoursCounted: 24, cloudCoverAvg: 30, radiationSumMj: 17.6,
      sunshineDurationS: 33_000, daylightDurationS: 46_900, sunrise: "2026-09-02T05:53:00", sunset: "2026-09-02T18:13:00",
      weatherCode: 51, temperatureMaxC: 27.3, temperatureMinC: 18.9, precipitationSumMm: 0.4, precipitationProbabilityMaxPct: 20,
      windSpeedMaxKmh: 5.5, windGustsMaxKmh: 9.1, windDirectionDominantDeg: 210, uvIndexMax: 6.2, fetchedAt: "2026-09-02T09:00:00.000Z",
    }]);
    const [written] = repository.listDaily("home-main", "2026-09-02", "2026-09-02");
    expect(written).toMatchObject({ date: "2026-09-02", weatherCode: 51, temperatureMaxC: 27.3, precipitationSumMm: 0.4, windDirectionDominantDeg: 210 });
  });
});
