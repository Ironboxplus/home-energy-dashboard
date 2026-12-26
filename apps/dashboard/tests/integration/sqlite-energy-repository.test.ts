import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import capture from "../fixtures/ha-live-capture.json";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import { SyncRunRepository } from "@/server/db/repositories/sync-run-repository";
import { parseGridDailyState, parseGridMonthlyState } from "@/server/home-assistant/state-grid-adapter";
import { createDatabaseWithLegacyRetiredSolarRows } from "../support/legacy-retired-solar-fixture";

const temporaryDirectories: string[] = [];

async function freshDatabase(): Promise<{ directory: string; path: string }> {
  const directory = await mkdtemp(join(tmpdir(), "home-energy-db-"));
  temporaryDirectories.push(directory);
  return { directory, path: join(directory, "home-energy.db") };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

describe("SQLite energy repository on a real disk database", () => {
  it("enables WAL, migrates once, makes daily upsert idempotent, survives a reconnect, and restores a consistent Backup API copy", async () => {
    const { directory, path } = await freshDatabase();
    const database = createDatabase(path);
    migrateDatabase(database, join(process.cwd(), "migrations"));
    const repository = new EnergyRepository(database);
    const syncRuns = new SyncRunRepository(database);
    const input = parseGridDailyState(capture.states.grid_daily).map((row) => ({
      source: "state_grid" as const,
      subjectId: "home-main",
      metric: "grid_energy_daily" as const,
      sourceEntityId: row.sourceEntityId,
      date: row.date,
      valueWh: row.valueWh,
      chargeCents: row.chargeCents,
      chargeQuality: row.chargeQuality,
      sourceUpdatedAt: row.sourceUpdatedAt,
      collectedAt: "2026-08-30T17:00:10.561Z",
      quality: "ok" as const,
    }));

    repository.upsertDaily(input);
    repository.upsertDaily(input);
    repository.upsertMonthly(parseGridMonthlyState(capture.states.grid_month_usage).flatMap((row) => [
      { source: "state_grid" as const, subjectId: "home-main", metric: "grid_energy_monthly" as const, sourceEntityId: row.sourceEntityId, month: row.month, valueInteger: row.usageWh, unit: "wh" as const, sourceUpdatedAt: row.sourceUpdatedAt, collectedAt: "2026-08-30T17:00:10.561Z", quality: "ok" as const },
      { source: "state_grid" as const, subjectId: "home-main", metric: "grid_charge_monthly" as const, sourceEntityId: row.sourceEntityId, month: row.month, valueInteger: row.chargeCents, unit: "cents" as const, sourceUpdatedAt: row.sourceUpdatedAt, collectedAt: "2026-08-30T17:00:10.561Z", quality: "ok" as const },
    ]));
    expect(syncRuns.latest()).toBeNull();
    expect(syncRuns.lastSuccessAt()).toBeNull();
    syncRuns.start("sqlite-real-run", "2026-08-30T17:00:10.561Z");
    syncRuns.finish("sqlite-real-run", "succeeded", input.length);
    expect(syncRuns.latest()).toEqual({ id: "sqlite-real-run", status: "succeeded" });
    const firstSuccessAt = syncRuns.lastSuccessAt();
    expect(firstSuccessAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

    // PLAN_UI_FIX_2 §12.4: a later run that fails must not erase the real
    // last-success fact -- lastSuccessAt() is exactly what lets the status
    // panel's 数据刷新 row keep reporting a real time even while the pipeline
    // is currently degraded, instead of going blank or lying with "now".
    syncRuns.start("sqlite-real-run-2", "2026-08-30T18:00:00.000Z");
    syncRuns.finish("sqlite-real-run-2", "failed", 0, "upstream_unavailable");
    expect(syncRuns.latest()).toEqual({ id: "sqlite-real-run-2", status: "failed" });
    expect(syncRuns.lastSuccessAt()).toBe(firstSuccessAt);

    expect(database.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(database.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(repository.listDaily("state_grid", "home-main", "grid_energy_daily", 90)).toHaveLength(input.length);
    expect(repository.listDaily("state_grid", "home-main", "grid_energy_daily", 2).map((row) => row.date)).toEqual(input.slice(-2).map((row) => row.date));
    expect(repository.listMonthlyAllSources("home-main", 2).map((row) => row.month)).toEqual(["2026-07", "2026-07"]);
    expect(database.prepare("select count(*) as count from energy_daily").get()).toEqual({ count: input.length });

    const backupPath = join(directory, "backup.db");
    await database.backup(backupPath);
    database.close();

    const reopened = createDatabase(path);
    migrateDatabase(reopened, join(process.cwd(), "migrations"));
    const reopenedRepository = new EnergyRepository(reopened);
    expect(reopenedRepository.listDaily("state_grid", "home-main", "grid_energy_daily", 90).at(-1)).toMatchObject({
      date: input.at(-1)!.date,
      valueWh: input.at(-1)!.valueWh,
    });
    reopened.close();

    const restored = new Database(backupPath, { readonly: true });
    expect(restored.prepare("select count(*) as count from energy_daily").get()).toEqual({ count: input.length });
    restored.close();
    expect((await readFile(backupPath)).byteLength).toBeGreaterThan(0);
  });

  it("keeps migration 0005's retired solar_energy_daily rows on disk as rollback evidence, and reads them back mechanically (no business filtering in the repository)", async () => {
    const { database } = await createDatabaseWithLegacyRetiredSolarRows(temporaryDirectories);
    const repository = new EnergyRepository(database);

    // Migration 0005 retires the two leftover 2026-08-30/08-31 rows written by the
    // long-broken official power_consumption_p_11_1 entity before it was removed
    // from collection. It must not physically delete them.
    const retired = database.prepare(`
      SELECT date, retired_at FROM energy_daily
      WHERE metric = 'solar_energy_daily' AND source_entity_id LIKE '%_power_consumption_p_11_1'
      ORDER BY date ASC
    `).all() as Array<{ date: string; retired_at: string | null }>;
    expect(retired.map((row) => row.date)).toEqual(["2026-08-30", "2026-08-31"]);
    expect(retired.every((row) => row.retired_at !== null)).toBe(true);

    // The repository itself is a mechanical CRUD layer: it must not re-encode
    // "which source entity is authoritative for this metric" as a SQL detail.
    // That decision lives once in domain/solar-daily-guard.ts and is applied by
    // callers (the dashboard snapshot builder, the ingestion existing-value
    // lookup) — so a plain listDaily read still returns the retired rows as-is.
    const rows = repository.listDaily("xiaomi_home", "home-main", "solar_energy_daily", 366);
    expect(rows.map((row) => row.date)).toEqual(["2026-08-30", "2026-08-31"]);
    expect(rows.every((row) => row.sourceEntityId.endsWith("_power_consumption_p_11_1"))).toBe(true);

    const totalRowCount = (database.prepare(`
      SELECT COUNT(*) AS count FROM energy_daily
      WHERE metric = 'solar_energy_daily' AND source_entity_id LIKE '%_power_consumption_p_11_1'
    `).get() as { count: number }).count;
    expect(totalRowCount).toBe(2);

    database.close();
  });
});
