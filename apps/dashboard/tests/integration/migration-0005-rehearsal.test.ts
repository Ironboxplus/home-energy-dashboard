import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, type SqliteDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { createDatabaseWithLegacyRetiredSolarRows, RETIRED_SOLAR_ENTITY_ID } from "../support/legacy-retired-solar-fixture";

// Pre-deploy hardening for migration 0005 ahead of a release that takes production
// from 4 migrations to 8+. Production's real shape (per PLAN_REFACTOR.MD 1.1/1.2) is
// two retired zero-Wh solar_energy_daily rows (2026-08-30, 2026-08-31) sitting
// alongside 62 real grid_energy_daily rows (2026-07-01..2026-08-31) and 14 real
// energy_monthly rows (grid_energy_monthly + grid_charge_monthly, 2026-01..07).
// These tests rehearse 0005 against that shape and prove — not assume — its
// re-run and crash-time behaviour.

const GRID_ENTITY = "sensor.example_state_grid_daily_usage";
const projectMigrationsDir = join(process.cwd(), "migrations");

const temporaryDirectories: string[] = [];
const openDatabases: SqliteDatabase[] = [];

afterEach(async () => {
  for (const database of openDatabases.splice(0)) {
    try { database.close(); } catch { /* some tests close their own handle mid-test */ }
  }
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

async function legacyMigrationsDirectory(): Promise<string> {
  const allFiles = (await readdir(projectMigrationsDir)).filter((file) => /^\d{4}_.+\.sql$/.test(file)).sort();
  const preRetirementFiles = allFiles.filter((file) => file < "0005");
  const directory = await mkdtemp(join(tmpdir(), "home-energy-migration-rehearsal-legacy-"));
  temporaryDirectories.push(directory);
  for (const file of preRetirementFiles) {
    await copyFile(join(projectMigrationsDir, file), join(directory, file));
  }
  return directory;
}

/** Seeds the realistic 62-day grid_energy_daily + 14-row energy_monthly shape from PLAN_REFACTOR.MD 1.1. */
function seedRealisticGridShape(database: SqliteDatabase): void {
  const seenAt = "2026-08-31T23:59:00.000Z";
  database.prepare(`INSERT INTO source_entities (source, entity_id, first_seen_at, last_seen_at) VALUES ('state_grid', ?, ?, ?)`)
    .run(GRID_ENTITY, seenAt, seenAt);

  const insertDaily = database.prepare(`
    INSERT INTO energy_daily (source, subject_id, metric, source_entity_id, date, value_wh, charge_cents, charge_quality, source_updated_at, collected_at, quality)
    VALUES ('state_grid', 'home-main', 'grid_energy_daily', ?, ?, ?, ?, 'ok', ?, ?, 'ok')
  `);
  let dayIndex = 0;
  for (const [year, month, days] of [[2026, 7, 31], [2026, 8, 31]] as const) {
    for (let day = 1; day <= days; day += 1) {
      const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      // Real production shape includes genuine zero-purchase days (solar covered
      // the load that day), not just nonzero readings.
      const valueWh = dayIndex % 5 === 0 ? 0 : 3_000 + dayIndex * 17;
      insertDaily.run(GRID_ENTITY, date, valueWh, Math.round(valueWh * 0.0052), `${date}T23:50:00.000Z`, `${date}T23:55:00.000Z`);
      dayIndex += 1;
    }
  }

  const insertMonthly = database.prepare(`
    INSERT INTO energy_monthly (source, subject_id, metric, source_entity_id, month, value_integer, unit, source_updated_at, collected_at, quality)
    VALUES ('state_grid', 'home-main', ?, ?, ?, ?, ?, ?, ?, 'ok')
  `);
  for (let month = 1; month <= 7; month += 1) {
    const key = `2026-${String(month).padStart(2, "0")}`;
    insertMonthly.run("grid_energy_monthly", GRID_ENTITY, key, 40_000 + month * 1_000, "wh", `${key}-28T00:00:00.000Z`, `${key}-28T00:05:00.000Z`);
    insertMonthly.run("grid_charge_monthly", GRID_ENTITY, key, 2_000 + month * 50, "cents", `${key}-28T00:00:00.000Z`, `${key}-28T00:05:00.000Z`);
  }
}

describe("migration 0005 rehearsed against a realistic production shape", () => {
  it("retires exactly the two known rows, touches nothing else, and leaves the database consistent", async () => {
    const { database } = await createDatabaseWithLegacyRetiredSolarRows(temporaryDirectories, { beforeUpgrade: seedRealisticGridShape });
    openDatabases.push(database);

    expect(database.pragma("integrity_check", { simple: true })).toBe("ok");

    const retired = database.prepare(`
      SELECT date, value_wh, retired_at FROM energy_daily
      WHERE metric = 'solar_energy_daily' AND source_entity_id = ?
      ORDER BY date ASC
    `).all(RETIRED_SOLAR_ENTITY_ID) as Array<{ date: string; value_wh: number; retired_at: string | null }>;
    expect(retired).toHaveLength(2);
    expect(retired[0]).toMatchObject({ date: "2026-08-30", value_wh: 0 });
    expect(retired[1]).toMatchObject({ date: "2026-08-31", value_wh: 0 });
    expect(retired[0]!.retired_at).not.toBeNull();
    expect(retired[1]!.retired_at).not.toBeNull();

    const touchedGridRows = (database.prepare(`SELECT COUNT(*) AS count FROM energy_daily WHERE metric = 'grid_energy_daily' AND retired_at IS NOT NULL`).get() as { count: number }).count;
    expect(touchedGridRows).toBe(0);

    const gridDailyCount = (database.prepare(`SELECT COUNT(*) AS count FROM energy_daily WHERE metric = 'grid_energy_daily'`).get() as { count: number }).count;
    expect(gridDailyCount).toBe(62);

    const monthlyCount = (database.prepare(`SELECT COUNT(*) AS count FROM energy_monthly`).get() as { count: number }).count;
    expect(monthlyCount).toBe(14);

    // 62 grid rows + 2 retired solar rows: 0005 must never delete or insert rows.
    const totalDailyCount = (database.prepare(`SELECT COUNT(*) AS count FROM energy_daily`).get() as { count: number }).count;
    expect(totalDailyCount).toBe(64);
  });

  it("is a safe no-op when migrateDatabase runs a second time against an already-migrated database", async () => {
    const { database } = await createDatabaseWithLegacyRetiredSolarRows(temporaryDirectories, { beforeUpgrade: seedRealisticGridShape });
    openDatabases.push(database);

    const before = database.prepare(`SELECT date, value_wh, retired_at FROM energy_daily ORDER BY metric, date`).all();
    const migrationCountBefore = (database.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get() as { count: number }).count;

    expect(() => migrateDatabase(database, projectMigrationsDir)).not.toThrow();

    const after = database.prepare(`SELECT date, value_wh, retired_at FROM energy_daily ORDER BY metric, date`).all();
    const migrationCountAfter = (database.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get() as { count: number }).count;
    expect(after).toEqual(before);
    expect(migrationCountAfter).toBe(migrationCountBefore);
  });

  it("proves a process killed mid-migration (uncommitted, never recorded) leaves nothing partially applied, and a fresh connection then applies cleanly", async () => {
    const legacyDir = await legacyMigrationsDirectory();
    const directory = await mkdtemp(join(tmpdir(), "home-energy-migration-crash-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "energy.db");

    const firstProcess = createDatabase(path);
    migrateDatabase(firstProcess, legacyDir); // production's actual pre-deploy shape: 0001-0004 only

    // Simulate the OS killing the process mid-migration: the schema change runs,
    // but the transaction is never committed and schema_migrations is never
    // written, exactly like a SIGKILL or power loss between exec() and COMMIT.
    firstProcess.exec("BEGIN");
    firstProcess.exec(readFileSync(join(projectMigrationsDir, "0005_solar_daily_source_purge.sql"), "utf8"));
    firstProcess.close();

    // A fresh connection to the same file, as if the process restarted.
    const secondProcess = createDatabase(path);
    openDatabases.push(secondProcess);
    const columnsBefore = secondProcess.prepare("PRAGMA table_info(energy_daily)").all() as Array<{ name: string }>;
    expect(columnsBefore.some((column) => column.name === "retired_at")).toBe(false);
    const recordedBefore = (secondProcess.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE filename = ?").get("0005_solar_daily_source_purge.sql") as { count: number }).count;
    expect(recordedBefore).toBe(0);

    // Nothing was left half-applied: a normal migrateDatabase run now succeeds
    // cleanly. The "partially applied deploy" scenario self-heals on restart
    // rather than wedging production, because SQLite's DDL is transactional.
    expect(() => migrateDatabase(secondProcess, projectMigrationsDir)).not.toThrow();
    const columnsAfter = secondProcess.prepare("PRAGMA table_info(energy_daily)").all() as Array<{ name: string }>;
    expect(columnsAfter.some((column) => column.name === "retired_at")).toBe(true);
  });

  it("documents the real failure when 0005's schema change already exists but schema_migrations was never told (drift applied outside migrateDatabase)", async () => {
    const legacyDir = await legacyMigrationsDirectory();
    const directory = await mkdtemp(join(tmpdir(), "home-energy-migration-drift-"));
    temporaryDirectories.push(directory);
    const database = createDatabase(join(directory, "energy.db"));
    openDatabases.push(database);
    migrateDatabase(database, legacyDir);

    // An operator applied 0005's SQL by hand (e.g. a manual hotfix) without ever
    // recording it in schema_migrations.
    database.exec(readFileSync(join(projectMigrationsDir, "0005_solar_daily_source_purge.sql"), "utf8"));

    expect(() => migrateDatabase(database, projectMigrationsDir)).toThrow(/0005_solar_daily_source_purge\.sql failed to apply/);
    expect(() => migrateDatabase(database, projectMigrationsDir)).toThrow(/duplicate column name/i);
  });
});
