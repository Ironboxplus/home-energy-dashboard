import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";

const temporaryDirectories: string[] = [];

async function freshDatabase(): Promise<{ directory: string; path: string }> {
  const directory = await mkdtemp(join(tmpdir(), "home-energy-db-ext-"));
  temporaryDirectories.push(directory);
  return { directory, path: join(directory, "home-energy.db") };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

describe("real SQLite migration 0006: TOU, balance, yearly and solar monthly persistence", () => {
  it("migrates cleanly on top of a fresh database and is idempotent to re-apply", async () => {
    const { path } = await freshDatabase();
    const database = createDatabase(path);
    migrateDatabase(database, join(process.cwd(), "migrations"));
    // Re-running must not throw (schema_migrations bookkeeping skips applied files).
    migrateDatabase(database, join(process.cwd(), "migrations"));
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>;
    expect(tables.map((row) => row.name)).toEqual(expect.arrayContaining(["grid_tou_daily", "grid_account_balance"]));
    database.close();
  });

  it("round-trips a real day's TOU breakdown in the same transaction as its daily usage", async () => {
    const { path } = await freshDatabase();
    const database = createDatabase(path);
    migrateDatabase(database, join(process.cwd(), "migrations"));
    const repository = new EnergyRepository(database);
    const collectedAt = "2026-09-01T07:00:00.000Z";
    repository.upsertDailyWithTou(
      [{ source: "state_grid", subjectId: "home-main", metric: "grid_energy_daily", sourceEntityId: "sensor.redacted_grid_daily", date: "2026-08-31", valueWh: 253_190, chargeCents: null, chargeQuality: "missing", sourceUpdatedAt: collectedAt, collectedAt, quality: "ok" }],
      [{ source: "state_grid", subjectId: "home-main", date: "2026-08-31", valleyWh: 142_290, flatWh: 0, peakWh: 110_890, tipWh: 0, consistencyStatus: "ok", sourceEntityId: "sensor.redacted_grid_daily", sourceUpdatedAt: collectedAt, collectedAt, quality: "ok" }],
    );
    const rows = repository.listGridTouDaily("home-main", 90);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ date: "2026-08-31", valleyWh: 142_290, peakWh: 110_890, consistencyStatus: "ok" });
    expect(repository.listDaily("state_grid", "home-main", "grid_energy_daily", 90)).toHaveLength(1);
    database.close();
  });

  it("upserts and reads back the single-row account balance, preserving null owe/penalty distinctly from zero", async () => {
    const { path } = await freshDatabase();
    const database = createDatabase(path);
    migrateDatabase(database, join(process.cwd(), "migrations"));
    const repository = new EnergyRepository(database);
    const collectedAt = "2026-09-01T07:00:00.000Z";
    repository.upsertGridBalance({ source: "state_grid", subjectId: "home-main", balanceCents: 12_850, historyOweCents: 0, penaltyCents: 0, balanceDate: "2026-09-01", accountType: "prepaid", sourceEntityId: "sensor.redacted_grid_balance", sourceUpdatedAt: collectedAt, collectedAt, quality: "ok" });
    expect(repository.getGridBalance("home-main")).toMatchObject({ balanceCents: 12_850, historyOweCents: 0, penaltyCents: 0, balanceDate: "2026-09-01" });

    repository.upsertGridBalance({ source: "state_grid", subjectId: "home-main", balanceCents: 25_000, historyOweCents: null, penaltyCents: null, balanceDate: null, accountType: "prepaid", sourceEntityId: "sensor.redacted_grid_balance", sourceUpdatedAt: collectedAt, collectedAt, quality: "ok" });
    const updated = repository.getGridBalance("home-main");
    expect(updated?.balanceCents).toBe(25_000);
    expect(updated?.historyOweCents).toBeNull();
    expect(repository.getGridBalance("home-does-not-exist")).toBeNull();
    database.close();
  });

  it("persists yearly cumulative usage/charge and inverter temperature through the widened latest_measurements table", async () => {
    const { path } = await freshDatabase();
    const database = createDatabase(path);
    migrateDatabase(database, join(process.cwd(), "migrations"));
    const repository = new EnergyRepository(database);
    const collectedAt = "2026-09-01T07:00:00.000Z";
    repository.upsertLatest([
      { source: "state_grid", subjectId: "home-main", metric: "grid_energy_year_current", sourceEntityId: "sensor.redacted_grid_energy_year", valueInteger: 600_000, unit: "wh", sourceUpdatedAt: collectedAt, collectedAt, quality: "ok" },
      { source: "state_grid", subjectId: "home-main", metric: "grid_charge_year_current", sourceEntityId: "sensor.redacted_grid_charge_year", valueInteger: 31_200, unit: "cents", sourceUpdatedAt: collectedAt, collectedAt, quality: "ok" },
      { source: "xiaomi_home", subjectId: "home-main", metric: "inverter_temperature", sourceEntityId: "sensor.redacted_inverter_temperature", valueInteger: 512, unit: "celsius_tenths", sourceUpdatedAt: collectedAt, collectedAt, quality: "ok" },
    ]);
    expect(repository.getLatest("state_grid", "home-main", "grid_energy_year_current")).toMatchObject({ valueInteger: 600_000 });
    expect(repository.getLatest("state_grid", "home-main", "grid_charge_year_current")).toMatchObject({ valueInteger: 31_200 });
    expect(repository.getLatest("xiaomi_home", "home-main", "inverter_temperature")).toMatchObject({ valueInteger: 512 });
    database.close();
  });

  it("persists a solar_energy_monthly snapshot from xiaomi_home through the widened energy_monthly table", async () => {
    const { path } = await freshDatabase();
    const database = createDatabase(path);
    migrateDatabase(database, join(process.cwd(), "migrations"));
    const repository = new EnergyRepository(database);
    const collectedAt = "2026-09-01T07:00:00.000Z";
    repository.upsertMonthly([
      { source: "xiaomi_home", subjectId: "home-main", metric: "solar_energy_monthly", sourceEntityId: "sensor.redacted_xiaomi_energy_month", month: "2026-09", valueInteger: 10_570, unit: "wh", sourceUpdatedAt: collectedAt, collectedAt, quality: "ok" },
    ]);
    const rows = repository.listMonthlyAllSources("home-main", 12);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "xiaomi_home", metric: "solar_energy_monthly", month: "2026-09", valueInteger: 10_570 });
    database.close();
  });
});
