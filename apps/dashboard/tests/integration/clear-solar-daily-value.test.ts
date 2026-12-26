import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, type SqliteDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import { persistSolarDailyCandidates } from "@/server/ingestion/solar-daily-ingestion";
import { clearSolarDailyValue, resolveDateArgument } from "../../scripts/clear-solar-daily-value";

const EXPECTED_ENTITY = "sensor.example_xiaomi_miot_energy_today";
const SUBJECT_ID = "home-main";
const temporaryDirectories: string[] = [];
const openDatabases: SqliteDatabase[] = [];

afterEach(async () => {
  for (const database of openDatabases.splice(0)) database.close();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

async function freshDatabase(): Promise<SqliteDatabase> {
  const directory = await mkdtemp(join(tmpdir(), "home-energy-clear-solar-daily-"));
  temporaryDirectories.push(directory);
  const database = createDatabase(join(directory, "energy.db"));
  openDatabases.push(database);
  migrateDatabase(database, join(process.cwd(), "migrations"));
  return database;
}

describe("resolveDateArgument", () => {
  it("refuses when no date is given", () => {
    expect(() => resolveDateArgument(["node", "clear-solar-daily-value.ts"])).toThrow(/Usage/);
  });

  it("refuses an unparseable date", () => {
    expect(() => resolveDateArgument(["node", "clear-solar-daily-value.ts", "not-a-date"])).toThrow();
  });

  it("refuses a date that fails real calendar validity, not just the regex shape", () => {
    expect(() => resolveDateArgument(["node", "clear-solar-daily-value.ts", "2026-02-30"])).toThrow();
  });

  it("accepts exactly one well-formed date", () => {
    expect(resolveDateArgument(["node", "clear-solar-daily-value.ts", "2026-08-14"])).toBe("2026-08-14");
  });
});

describe("clearSolarDailyValue against a real SQLite database", () => {
  it("clears exactly the requested date and leaves every other date untouched", async () => {
    const database = await freshDatabase();
    const repository = new EnergyRepository(database);
    // A spurious high value (e.g. a bad cloud statistic) locked in by the
    // monotonicity guard, sitting next to a normal, correct day.
    repository.upsertDaily([
      { source: "xiaomi_home", subjectId: SUBJECT_ID, metric: "solar_energy_daily", sourceEntityId: EXPECTED_ENTITY, date: "2026-08-14", valueWh: 999_000, chargeCents: null, chargeQuality: "missing", sourceUpdatedAt: "2026-08-14T12:00:00.000Z", collectedAt: "2026-08-14T12:00:05.000Z", quality: "ok" },
      { source: "xiaomi_home", subjectId: SUBJECT_ID, metric: "solar_energy_daily", sourceEntityId: EXPECTED_ENTITY, date: "2026-08-15", valueWh: 5_000, chargeCents: null, chargeQuality: "missing", sourceUpdatedAt: "2026-08-15T12:00:00.000Z", collectedAt: "2026-08-15T12:00:05.000Z", quality: "ok" },
    ]);

    const result = clearSolarDailyValue(database, SUBJECT_ID, "2026-08-14");
    expect(result).toMatchObject({ cleared: true, date: "2026-08-14", removed: { valueWh: 999_000, sourceEntityId: EXPECTED_ENTITY } });

    const remaining = repository.listDaily("xiaomi_home", SUBJECT_ID, "solar_energy_daily", 10);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ date: "2026-08-15", valueWh: 5_000 });
  });

  it("reports nothing-to-clear rather than erroring when no row exists for the date", async () => {
    const database = await freshDatabase();
    const result = clearSolarDailyValue(database, SUBJECT_ID, "2026-08-14");
    expect(result).toEqual({ cleared: false, date: "2026-08-14" });
  });

  it("refuses an unparseable or invalid date even when called directly, not just from the CLI wrapper", async () => {
    const database = await freshDatabase();
    expect(() => clearSolarDailyValue(database, SUBJECT_ID, "not-a-date")).toThrow();
    expect(() => clearSolarDailyValue(database, SUBJECT_ID, "2026-02-30")).toThrow();
  });

  it("lets the monotonicity guard accept a fresh lower value for the date once it has been cleared", async () => {
    const database = await freshDatabase();
    const repository = new EnergyRepository(database);
    repository.upsertDaily([
      { source: "xiaomi_home", subjectId: SUBJECT_ID, metric: "solar_energy_daily", sourceEntityId: EXPECTED_ENTITY, date: "2026-08-14", valueWh: 999_000, chargeCents: null, chargeQuality: "missing", sourceUpdatedAt: "2026-08-14T12:00:00.000Z", collectedAt: "2026-08-14T12:00:05.000Z", quality: "ok" },
    ]);

    // Before clearing: the guard correctly refuses to let a plausible real
    // reading overwrite the spurious 999 kWh value.
    const beforeClear = persistSolarDailyCandidates(repository, SUBJECT_ID, [EXPECTED_ENTITY], [
      { date: "2026-08-14", valueWh: 6_500, sourceEntityId: EXPECTED_ENTITY, sourceUpdatedAt: "2026-08-16T00:00:00.000Z" },
    ], "2026-08-16T00:00:05.000Z");
    expect(beforeClear.accepted).toEqual([]);
    expect(beforeClear.rejected[0]).toMatchObject({ reason: "recorder_overwrite_guarded" });

    const result = clearSolarDailyValue(database, SUBJECT_ID, "2026-08-14");
    expect(result.cleared).toBe(true);

    // After clearing: the same lower, correct value is now accepted.
    const afterClear = persistSolarDailyCandidates(repository, SUBJECT_ID, [EXPECTED_ENTITY], [
      { date: "2026-08-14", valueWh: 6_500, sourceEntityId: EXPECTED_ENTITY, sourceUpdatedAt: "2026-08-16T00:00:00.000Z" },
    ], "2026-08-16T00:00:05.000Z");
    expect(afterClear.accepted).toHaveLength(1);
    expect(repository.listDaily("xiaomi_home", SUBJECT_ID, "solar_energy_daily", 10)).toEqual([
      expect.objectContaining({ date: "2026-08-14", valueWh: 6_500 }),
    ]);
  });
});
