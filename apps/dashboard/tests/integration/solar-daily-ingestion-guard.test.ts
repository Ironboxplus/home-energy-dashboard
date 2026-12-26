import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import { persistSolarDailyCandidates } from "@/server/ingestion/solar-daily-ingestion";

const EXPECTED_ENTITY = "sensor.example_xiaomi_miot_energy_today";
const RETIRED_ENTITY = "sensor.example_xiaomi_home_power_consumption_p_11_1";
const temporaryDirectories: string[] = [];
const openDatabases: Array<{ close(): void }> = [];

afterEach(async () => {
  for (const database of openDatabases.splice(0)) database.close();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

async function freshRepository(): Promise<EnergyRepository> {
  const directory = await mkdtemp(join(tmpdir(), "home-energy-solar-guard-"));
  temporaryDirectories.push(directory);
  const database = createDatabase(join(directory, "energy.db"));
  openDatabases.push(database);
  migrateDatabase(database, join(process.cwd(), "migrations"));
  return new EnergyRepository(database);
}

describe("persistSolarDailyCandidates against a real SQLite database", () => {
  it("never lets a same-date Recorder change overwrite an already-persisted larger Today-entity value", async () => {
    const repository = await freshRepository();
    // First refresh of the day: the Today entity read 10.57 kWh directly.
    const first = persistSolarDailyCandidates(repository, "home-main", [EXPECTED_ENTITY], [
      { date: "2026-09-01", valueWh: 10_570, sourceEntityId: EXPECTED_ENTITY, sourceUpdatedAt: "2026-09-01T08:22:00.000Z" },
    ], "2026-09-01T08:22:05.000Z");
    expect(first.accepted).toHaveLength(1);
    expect(repository.listDaily("xiaomi_home", "home-main", "solar_energy_daily", 10)).toEqual([
      expect.objectContaining({ date: "2026-09-01", valueWh: 10_570 }),
    ]);

    // Next day's refresh re-fetches Recorder statistics for the now-completed 9-01,
    // which only observed the entity from mid-afternoon: change=2.76 kWh.
    const second = persistSolarDailyCandidates(repository, "home-main", [EXPECTED_ENTITY], [
      { date: "2026-09-01", valueWh: 2_760, sourceEntityId: EXPECTED_ENTITY, sourceUpdatedAt: "2026-09-02T00:05:00.000Z" },
    ], "2026-09-02T00:05:05.000Z");

    expect(second.accepted).toEqual([]);
    expect(second.rejected).toHaveLength(1);
    expect(second.rejected[0]).toMatchObject({ reason: "recorder_overwrite_guarded" });
    expect(repository.listDaily("xiaomi_home", "home-main", "solar_energy_daily", 10)).toEqual([
      expect.objectContaining({ date: "2026-09-01", valueWh: 10_570 }),
    ]);
  });

  it("never persists a candidate whose source entity is not the currently mapped solar_energy_today entity", async () => {
    const repository = await freshRepository();
    const result = persistSolarDailyCandidates(repository, "home-main", [EXPECTED_ENTITY], [
      { date: "2026-08-30", valueWh: 0, sourceEntityId: RETIRED_ENTITY, sourceUpdatedAt: "2026-08-30T10:00:00.000Z" },
    ], "2026-08-30T10:00:05.000Z");

    expect(result.accepted).toEqual([]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]).toMatchObject({ reason: "source_entity_mismatch" });
    expect(repository.listDaily("xiaomi_home", "home-main", "solar_energy_daily", 10)).toEqual([]);
  });

  it("persists a later larger reading for the same date from the correct entity", async () => {
    const repository = await freshRepository();
    persistSolarDailyCandidates(repository, "home-main", [EXPECTED_ENTITY], [
      { date: "2026-09-01", valueWh: 4_000, sourceEntityId: EXPECTED_ENTITY, sourceUpdatedAt: "2026-09-01T10:00:00.000Z" },
    ], "2026-09-01T10:00:05.000Z");
    const later = persistSolarDailyCandidates(repository, "home-main", [EXPECTED_ENTITY], [
      { date: "2026-09-01", valueWh: 10_570, sourceEntityId: EXPECTED_ENTITY, sourceUpdatedAt: "2026-09-01T20:00:00.000Z" },
    ], "2026-09-01T20:00:05.000Z");

    expect(later.accepted).toHaveLength(1);
    expect(repository.listDaily("xiaomi_home", "home-main", "solar_energy_daily", 10)).toEqual([
      expect.objectContaining({ date: "2026-09-01", valueWh: 10_570 }),
    ]);
  });
});
