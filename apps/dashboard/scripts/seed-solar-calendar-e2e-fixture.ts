// One-off fixture builder for the black-box "missing vs 0 kWh" solar calendar test
// (tests/e2e/solar-calendar-missing.spec.ts). Reconstructs the real production
// defect on a dedicated, disposable SQLite file: two retired power_consumption_p_11_1
// rows that predate migration 0005, plus one legitimate zero-kWh day from the
// correctly mapped entity for visual contrast. Real migrations, real SQLite, no mocks.
import process from "node:process";
process.loadEnvFile(".env.local");

import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import capture from "../tests/fixtures/ha-live-capture.json";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import { getServerEnvironment } from "@/server/env";
import { parseGridCurrentMonthState, parseGridDailyState, parseGridMonthlyState } from "@/server/home-assistant/state-grid-adapter";
import { parseXiaomiEnergyState, parseXiaomiPowerState } from "@/server/home-assistant/xiaomi-energy-adapter";

export const RETIRED_ENTITY_ID = "sensor.redacted_inverter_power_consumption_p_11_1";
export const SUBJECT_ID = "home-main";
export const RETIRED_DATES = ["2026-08-05", "2026-08-06"] as const;
export const LEGIT_ZERO_DATE = "2026-08-10";

async function main(): Promise<void> {
  const environment = getServerEnvironment();
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    // Step 1: seed the two retired rows against a database that predates migration
    // 0005, exactly mirroring the real production defect, then bring the schema
    // current so 0005 retires them for real instead of the fixture faking the result.
    const projectMigrationsDir = environment.DASHBOARD_MIGRATIONS_DIR;
    const allMigrationFiles = (await readdir(projectMigrationsDir)).filter((file) => /^\d{4}_.+\.sql$/.test(file)).sort();
    const preRetirementFiles = allMigrationFiles.filter((file) => file < "0005");
    const legacyMigrationsDir = await mkdtemp(join(tmpdir(), "home-energy-e2e-legacy-migrations-"));
    for (const file of preRetirementFiles) await copyFile(join(projectMigrationsDir, file), join(legacyMigrationsDir, file));
    migrateDatabase(database, legacyMigrationsDir);
    await rm(legacyMigrationsDir, { recursive: true, force: true });

    const legacySeenAt = "2026-08-05T16:00:00.000Z";
    database.prepare(`
      INSERT OR IGNORE INTO source_entities (source, entity_id, first_seen_at, last_seen_at) VALUES ('xiaomi_home', ?, ?, ?)
    `).run(RETIRED_ENTITY_ID, legacySeenAt, legacySeenAt);
    const insertLegacyDaily = database.prepare(`
      INSERT INTO energy_daily (source, subject_id, metric, source_entity_id, date, value_wh, charge_cents, charge_quality, source_updated_at, collected_at, quality)
      VALUES ('xiaomi_home', ?, 'solar_energy_daily', ?, ?, 0, NULL, 'missing', ?, ?, 'ok')
    `);
    for (const date of RETIRED_DATES) {
      insertLegacyDaily.run(SUBJECT_ID, RETIRED_ENTITY_ID, date, `${date}T16:00:00.000Z`, legacySeenAt);
    }

    // Step 2: bring the database up to the current schema. Only 0005+ apply from
    // here since the earlier files were already recorded under the same filenames.
    migrateDatabase(database, projectMigrationsDir);

    const repository = new EnergyRepository(database);
    const now = new Date().toISOString();
    const solarToday = parseXiaomiEnergyState(capture.states.solar_energy_today);
    const solarMonth = parseXiaomiEnergyState(capture.states.solar_energy_month);
    const solarPower = parseXiaomiPowerState(capture.states.solar_power_now);
    const gridDaily = parseGridDailyState(capture.states.grid_daily);
    const gridMonthly = parseGridMonthlyState(capture.states.grid_month_usage);
    let gridCurrent: ReturnType<typeof parseGridCurrentMonthState> | null = null;
    try { gridCurrent = parseGridCurrentMonthState(capture.states.grid_current_month); } catch { /* real first-of-month capture can legitimately be unknown */ }

    // Step 3: one legitimate zero-kWh day from the correctly mapped entity, for
    // visual contrast against the (now invisible) retired rows.
    repository.upsertDaily([
      { source: "xiaomi_home", subjectId: SUBJECT_ID, metric: "solar_energy_daily", sourceEntityId: solarToday.sourceEntityId, date: LEGIT_ZERO_DATE, valueWh: 0, chargeCents: null, chargeQuality: "missing", sourceUpdatedAt: `${LEGIT_ZERO_DATE}T16:00:00.000Z`, collectedAt: now, quality: "ok" },
      ...gridDaily.map((row) => ({ source: "state_grid" as const, subjectId: SUBJECT_ID, metric: "grid_energy_daily" as const, sourceEntityId: row.sourceEntityId, date: row.date, valueWh: row.valueWh, chargeCents: row.chargeCents, chargeQuality: row.chargeQuality, sourceUpdatedAt: row.sourceUpdatedAt, collectedAt: now, quality: "ok" as const })),
    ]);
    repository.upsertMonthly(gridMonthly.flatMap((row) => [
      { source: "state_grid" as const, subjectId: SUBJECT_ID, metric: "grid_energy_monthly" as const, sourceEntityId: row.sourceEntityId, month: row.month, valueInteger: row.usageWh, unit: "wh" as const, sourceUpdatedAt: row.sourceUpdatedAt, collectedAt: now, quality: "ok" as const },
      { source: "state_grid" as const, subjectId: SUBJECT_ID, metric: "grid_charge_monthly" as const, sourceEntityId: row.sourceEntityId, month: row.month, valueInteger: row.chargeCents, unit: "cents" as const, sourceUpdatedAt: row.sourceUpdatedAt, collectedAt: now, quality: "ok" as const },
    ]));
    repository.upsertLatest([
      ...(gridCurrent ? [{ source: "state_grid" as const, subjectId: SUBJECT_ID, metric: "grid_energy_month_current" as const, sourceEntityId: gridCurrent.sourceEntityId, valueInteger: gridCurrent.valueWh, unit: "wh" as const, sourceUpdatedAt: gridCurrent.sourceUpdatedAt, collectedAt: now, quality: "ok" as const }] : []),
      { source: "xiaomi_home", subjectId: SUBJECT_ID, metric: "solar_energy_today", sourceEntityId: solarToday.sourceEntityId, valueInteger: solarToday.valueWh, unit: "wh", sourceUpdatedAt: solarToday.sourceUpdatedAt, collectedAt: now, quality: "ok" },
      { source: "xiaomi_home", subjectId: SUBJECT_ID, metric: "solar_energy_month", sourceEntityId: solarMonth.sourceEntityId, valueInteger: solarMonth.valueWh, unit: "wh", sourceUpdatedAt: solarMonth.sourceUpdatedAt, collectedAt: now, quality: "ok" },
      { source: "xiaomi_home", subjectId: SUBJECT_ID, metric: "solar_power_now", sourceEntityId: solarPower.sourceEntityId, valueInteger: solarPower.valueW, unit: "w", sourceUpdatedAt: solarPower.sourceUpdatedAt, collectedAt: now, quality: "ok" },
    ]);

    process.stdout.write(`Seeded solar calendar missing/zero fixture into ${environment.DASHBOARD_DB_PATH}.\n`);
  } finally {
    database.close();
  }
}

void main();
