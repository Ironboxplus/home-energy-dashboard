import { copyFile, mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, type SqliteDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";

export const RETIRED_SOLAR_ENTITY_ID = "sensor.example_xiaomi_home_power_consumption_p_11_1";

/**
 * Reconstructs the real production defect: two zero-Wh solar_energy_daily rows
 * written by the long-broken official power_consumption_p_11_1 entity before it
 * was removed from collection, sitting in a database that predates migration 0005.
 * Then brings the database up to the current schema (including 0005), so tests can
 * assert the retroactive fixup without ever seeding a fresh database with dirty rows
 * out of nothing.
 */
export async function createDatabaseWithLegacyRetiredSolarRows(
  temporaryDirectories: string[],
  options: { beforeUpgrade?: (database: SqliteDatabase) => void } = {},
): Promise<{ database: SqliteDatabase; path: string }> {
  const projectMigrationsDir = join(process.cwd(), "migrations");
  const allMigrationFiles = (await readdir(projectMigrationsDir)).filter((file) => /^\d{4}_.+\.sql$/.test(file)).sort();
  const preRetirementFiles = allMigrationFiles.filter((file) => file < "0005");

  const legacyMigrationsDir = await mkdtemp(join(tmpdir(), "home-energy-legacy-migrations-"));
  temporaryDirectories.push(legacyMigrationsDir);
  for (const file of preRetirementFiles) {
    await copyFile(join(projectMigrationsDir, file), join(legacyMigrationsDir, file));
  }

  const directory = await mkdtemp(join(tmpdir(), "home-energy-legacy-db-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "energy.db");
  const database = createDatabase(path);
  migrateDatabase(database, legacyMigrationsDir);

  const seenAt = "2026-08-31T16:00:00.000Z";
  database.prepare(`
    INSERT INTO source_entities (source, entity_id, first_seen_at, last_seen_at) VALUES ('xiaomi_home', ?, ?, ?)
  `).run(RETIRED_SOLAR_ENTITY_ID, seenAt, seenAt);
  const insertLegacyDaily = database.prepare(`
    INSERT INTO energy_daily (source, subject_id, metric, source_entity_id, date, value_wh, charge_cents, charge_quality, source_updated_at, collected_at, quality)
    VALUES ('xiaomi_home', 'home-main', 'solar_energy_daily', ?, ?, 0, NULL, 'missing', ?, ?, 'ok')
  `);
  insertLegacyDaily.run(RETIRED_SOLAR_ENTITY_ID, "2026-08-30", "2026-08-30T16:00:00.000Z", seenAt);
  insertLegacyDaily.run(RETIRED_SOLAR_ENTITY_ID, "2026-08-31", "2026-08-31T16:00:00.000Z", seenAt);

  // Callers that want to rehearse 0005 against a realistic pre-existing shape
  // (bulk grid rows etc.) seed them here, before the database is upgraded past
  // the legacy (pre-0005) schema.
  options.beforeUpgrade?.(database);

  // Bring the database up to the current schema. Only 0005+ apply from here since
  // the earlier files were already recorded in schema_migrations under the same
  // filenames.
  migrateDatabase(database, projectMigrationsDir);

  return { database, path };
}
