import process from "node:process";
import { pathToFileURL } from "node:url";
import { assertShanghaiDate } from "@/domain/time";
import { loadEntityMap } from "@/server/config/entity-map";
import { createDatabase, type SqliteDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { getServerEnvironment } from "@/server/env";

type StoredSolarDailyRow = { source_entity_id: string; value_wh: number; quality: string; retired_at: string | null };

export type ClearSolarDailyValueResult =
  | { cleared: false; date: string }
  | { cleared: true; date: string; removed: { sourceEntityId: string; valueWh: number; quality: string; retiredAt: string | null } };

/**
 * domain/solar-daily-guard.ts's monotonicity check has no recovery path by
 * design: it must never accept a smaller candidate for a date that already has
 * a stored value, because that is exactly the real 2.76-overwriting-10.57 bug
 * it exists to prevent (see solar-daily-guard.test.ts). If a spurious high
 * value is ever persisted for a date (e.g. a bad Recorder statistic), that
 * date is locked at the wrong value forever unless an operator deliberately
 * clears it. This is that escape hatch: it operates on exactly one
 * caller-supplied date, never a range or a default, and never guesses whether
 * a value "looks wrong" — that judgement call belongs to the operator invoking
 * this script by hand, not to a heuristic in code.
 */
export function clearSolarDailyValue(database: SqliteDatabase, subjectId: string, date: string): ClearSolarDailyValueResult {
  assertShanghaiDate(date);
  const existing = database.prepare(`
    SELECT source_entity_id, value_wh, quality, retired_at
    FROM energy_daily
    WHERE source = 'xiaomi_home' AND subject_id = ? AND metric = 'solar_energy_daily' AND date = ?
  `).get(subjectId, date) as StoredSolarDailyRow | undefined;

  if (!existing) {
    return { cleared: false, date };
  }

  database.prepare(`
    DELETE FROM energy_daily
    WHERE source = 'xiaomi_home' AND subject_id = ? AND metric = 'solar_energy_daily' AND date = ?
  `).run(subjectId, date);

  return {
    cleared: true,
    date,
    removed: {
      sourceEntityId: existing.source_entity_id,
      valueWh: existing.value_wh,
      quality: existing.quality,
      retiredAt: existing.retired_at,
    },
  };
}

/** Pure argv parsing so "no date given" / "unparseable date" are testable without touching env or a database. */
export function resolveDateArgument(argv: readonly string[]): string {
  const dateArgument = argv[2];
  if (!dateArgument) {
    throw new Error("Usage: pnpm db:clear-solar-daily-value -- YYYY-MM-DD (exactly one explicit date; never a range, never a default)");
  }
  return assertShanghaiDate(dateArgument);
}

function main(): void {
  process.loadEnvFile(".env.local");
  const date = resolveDateArgument(process.argv);

  const environment = getServerEnvironment();
  const entityMap = loadEntityMap(environment.DASHBOARD_ENTITY_MAP_PATH);
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    const preview = database.prepare(`
      SELECT source_entity_id, value_wh, quality, retired_at
      FROM energy_daily
      WHERE source = 'xiaomi_home' AND subject_id = ? AND metric = 'solar_energy_daily' AND date = ?
    `).get(entityMap.subject_id, date) as StoredSolarDailyRow | undefined;

    if (!preview) {
      process.stdout.write(`No stored solar_energy_daily row for ${date} (subject ${entityMap.subject_id}); nothing to clear.\n`);
      return;
    }
    process.stdout.write(
      `About to clear solar_energy_daily for ${date}: ${(preview.value_wh / 1_000).toFixed(2)} kWh from ${preview.source_entity_id}` +
        ` (quality=${preview.quality}${preview.retired_at ? `, retired_at=${preview.retired_at}` : ""}).\n`,
    );
    const result = clearSolarDailyValue(database, entityMap.subject_id, date);
    if (result.cleared) {
      process.stdout.write(`Cleared. The next collection cycle may write a fresh value for ${date}.\n`);
    }
  } finally {
    database.close();
  }
}

// Guarded so importing this module (e.g. from a test) never triggers argv/env/DB
// side effects; main() only runs when this file is the actual process entrypoint.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
