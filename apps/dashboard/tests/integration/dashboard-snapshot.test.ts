import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import capture from "../fixtures/ha-live-capture.json";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import { buildDashboardSnapshot } from "@/server/services/dashboard-snapshot";
import {
  parseGridDailyState,
  parseGridMonthlyState,
} from "@/server/home-assistant/state-grid-adapter";
import {
  parseXiaomiEnergyState,
  parseXiaomiPowerState,
} from "@/server/home-assistant/xiaomi-energy-adapter";
import { createDatabaseWithLegacyRetiredSolarRows } from "../support/legacy-retired-solar-fixture";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) =>
        rm(directory, { recursive: true, force: true }).catch(() => undefined),
      ),
  );
});

describe("dashboard snapshot contract", () => {
  it("serializes the captured HA values as exact strings with a stable ETag input version", async () => {
    const directory = await mkdtemp(join(tmpdir(), "home-energy-snapshot-"));
    temporaryDirectories.push(directory);
    const database = createDatabase(join(directory, "energy.db"));
    migrateDatabase(database, join(process.cwd(), "migrations"));
    const repository = new EnergyRepository(database);
    const collectedAt = "2026-08-30T17:00:10.561Z";
    const daily = parseGridDailyState(capture.states.grid_daily);
    const monthly = parseGridMonthlyState(capture.states.grid_month_usage);
    const solarToday = parseXiaomiEnergyState(
      capture.states.solar_energy_today,
    );
    const solarMonth = parseXiaomiEnergyState(
      capture.states.solar_energy_month,
    );
    const solarPower = parseXiaomiPowerState(capture.states.solar_power_now);

    repository.upsertDaily(
      daily.map((row) => ({
        source: "state_grid" as const,
        subjectId: "home-main",
        metric: "grid_energy_daily" as const,
        sourceEntityId: row.sourceEntityId,
        date: row.date,
        valueWh: row.valueWh,
        chargeCents: row.chargeCents,
        chargeQuality: row.chargeQuality,
        sourceUpdatedAt: row.sourceUpdatedAt,
        collectedAt,
        quality: "ok" as const,
      })),
    );
    repository.upsertMonthly(
      monthly.flatMap((row) => [
        {
          source: "state_grid" as const,
          subjectId: "home-main",
          metric: "grid_energy_monthly" as const,
          sourceEntityId: row.sourceEntityId,
          month: row.month,
          valueInteger: row.usageWh,
          unit: "wh" as const,
          sourceUpdatedAt: row.sourceUpdatedAt,
          collectedAt,
          quality: "ok" as const,
        },
        {
          source: "state_grid" as const,
          subjectId: "home-main",
          metric: "grid_charge_monthly" as const,
          sourceEntityId: row.sourceEntityId,
          month: row.month,
          valueInteger: row.chargeCents,
          unit: "cents" as const,
          sourceUpdatedAt: row.sourceUpdatedAt,
          collectedAt,
          quality: "ok" as const,
        },
      ]),
    );
    repository.upsertLatest([
      {
        source: "xiaomi_home",
        subjectId: "home-main",
        metric: "solar_energy_today",
        sourceEntityId: solarToday.sourceEntityId,
        valueInteger: solarToday.valueWh,
        unit: "wh",
        sourceUpdatedAt: solarToday.sourceUpdatedAt,
        collectedAt,
        quality: "ok",
      },
      {
        source: "xiaomi_home",
        subjectId: "home-main",
        metric: "solar_energy_month",
        sourceEntityId: solarMonth.sourceEntityId,
        valueInteger: solarMonth.valueWh,
        unit: "wh",
        sourceUpdatedAt: solarMonth.sourceUpdatedAt,
        collectedAt,
        quality: "ok",
      },
      {
        source: "xiaomi_home",
        subjectId: "home-main",
        metric: "solar_power_now",
        sourceEntityId: solarPower.sourceEntityId,
        valueInteger: solarPower.valueW,
        unit: "w",
        sourceUpdatedAt: solarPower.sourceUpdatedAt,
        collectedAt,
        quality: "ok",
      },
    ]);

    const generatedAt = new Date("2026-08-30T17:01:00.000Z");
    const ttl = { gridTtlMs: 6 * 60 * 60 * 1_000, xiaomiTtlMs: 5 * 60 * 1_000 };
    const first = buildDashboardSnapshot(
      repository,
      "home-main",
      generatedAt,
      ttl,
    );
    const second = buildDashboardSnapshot(
      repository,
      "home-main",
      new Date("2026-08-30T17:02:00.000Z"),
      ttl,
    );

    expect(first.summary).toMatchObject({
      grid_yesterday_kwh: String(daily.at(-1)!.valueWh / 1_000)
        .replace(/(\.\d*?)0+$/, "$1")
        .replace(/\.$/, ""),
      grid_month_kwh: null,
      grid_latest_settled_month_charge_cny: String(
        monthly.at(-1)!.chargeCents / 100,
      )
        .replace(/(\.\d*?)0+$/, "$1")
        .replace(/\.$/, ""),
      solar_energy_today_kwh: String(solarToday.valueWh / 1_000)
        .replace(/(\.\d*?)0+$/, "$1")
        .replace(/\.$/, ""),
      solar_energy_month_kwh: String(solarMonth.valueWh / 1_000)
        .replace(/(\.\d*?)0+$/, "$1")
        .replace(/\.$/, ""),
      solar_power_w: String(solarPower.valueW),
    });
    expect(first.series.grid_daily.at(-1)).toMatchObject({
      date: daily.at(-1)!.date,
      kwh: first.summary.grid_yesterday_kwh,
    });
    expect(first.series.grid_monthly).toHaveLength(7);
    expect(first.snapshot_version).toBe(second.snapshot_version);
    expect(first.generated_at).not.toBe(second.generated_at);
    database.close();
  });

  it("uses caller-provided per-source TTLs rather than hidden snapshot constants", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "home-energy-snapshot-ttl-"),
    );
    temporaryDirectories.push(directory);
    const database = createDatabase(join(directory, "energy.db"));
    try {
      migrateDatabase(database, join(process.cwd(), "migrations"));
      const repository = new EnergyRepository(database);
      const gridDaily = parseGridDailyState(capture.states.grid_daily).at(-1)!;
      const solarToday = parseXiaomiEnergyState(
        capture.states.solar_energy_today,
      );
      const solarMonth = parseXiaomiEnergyState(
        capture.states.solar_energy_month,
      );
      const solarPower = parseXiaomiPowerState(capture.states.solar_power_now);
      // A cumulative HA entity can retain an old `last_updated` while a new
      // authenticated poll successfully observes the same value. Freshness is
      // therefore based on this collection receipt, not on a value change.
      // The real captured/seeded SQLite cache can contain a standards-valid
      // +00:00 offset with six fractional digits. Public JSON normalizes it to Z.
      const collectedAt = "2026-08-31T01:27:03.411105+00:00";
      const normalizedCollectedAt = "2026-08-31T01:27:03.411Z";

      repository.upsertDaily([
        {
          source: "state_grid",
          subjectId: "home-main",
          metric: "grid_energy_daily",
          sourceEntityId: gridDaily.sourceEntityId,
          date: gridDaily.date,
          valueWh: gridDaily.valueWh,
          chargeCents: gridDaily.chargeCents,
          chargeQuality: gridDaily.chargeQuality,
          sourceUpdatedAt: gridDaily.sourceUpdatedAt,
          collectedAt,
          quality: "ok",
        },
      ]);
      repository.upsertLatest([
        {
          source: "xiaomi_home",
          subjectId: "home-main",
          metric: "solar_energy_today",
          sourceEntityId: solarToday.sourceEntityId,
          valueInteger: solarToday.valueWh,
          unit: "wh",
          sourceUpdatedAt: solarToday.sourceUpdatedAt,
          collectedAt,
          quality: "ok",
        },
        {
          source: "xiaomi_home",
          subjectId: "home-main",
          metric: "solar_energy_month",
          sourceEntityId: solarMonth.sourceEntityId,
          valueInteger: solarMonth.valueWh,
          unit: "wh",
          sourceUpdatedAt: solarMonth.sourceUpdatedAt,
          collectedAt,
          quality: "ok",
        },
        {
          source: "xiaomi_home",
          subjectId: "home-main",
          metric: "solar_power_now",
          sourceEntityId: solarPower.sourceEntityId,
          valueInteger: solarPower.valueW,
          unit: "w",
          sourceUpdatedAt: solarPower.sourceUpdatedAt,
          collectedAt,
          quality: "ok",
        },
      ]);

      const now = new Date(new Date(collectedAt).getTime() + 2_000);
      const fresh = buildDashboardSnapshot(repository, "home-main", now, {
        gridTtlMs: 5_000,
        xiaomiTtlMs: 5_000,
      });
      const expired = buildDashboardSnapshot(repository, "home-main", now, {
        gridTtlMs: 1,
        xiaomiTtlMs: 1,
      });

      expect(fresh.freshness.state_grid.status).toBe("ok");
      expect(fresh.freshness.xiaomi_home.status).toBe("ok");
      expect(fresh.freshness.state_grid.collected_at).toBe(
        normalizedCollectedAt,
      );
      expect(fresh.freshness.xiaomi_home.collected_at).toBe(
        normalizedCollectedAt,
      );
      expect(fresh.freshness.state_grid.source_updated_at).toBe(
        gridDaily.sourceUpdatedAt,
      );
      expect(fresh.freshness.xiaomi_home.source_updated_at).toBe(
        solarToday.sourceUpdatedAt,
      );
      expect(expired.freshness.state_grid.status).toBe("stale");
      expect(expired.freshness.xiaomi_home.status).toBe("stale");
    } finally {
      database.close();
    }
  });

  it("does not let fresh history and power hide a missing or stale live energy reading, and recovers after all readings refresh", () => {
    const database = createDatabase(":memory:");
    try {
      migrateDatabase(database, join(process.cwd(), "migrations"));
      const repository = new EnergyRepository(database);
      const now = new Date("2026-10-17T07:00:00Z"),
        current = now.toISOString();
      const today = parseXiaomiEnergyState(capture.states.solar_energy_today);
      const month = parseXiaomiEnergyState(capture.states.solar_energy_month);
      const power = parseXiaomiPowerState(capture.states.solar_power_now);
      const row = (
        metric: "solar_energy_today" | "solar_energy_month",
        value: typeof today,
        collectedAt: string,
      ) => ({
        source: "xiaomi_home" as const,
        subjectId: "home-main",
        metric,
        sourceEntityId: value.sourceEntityId,
        valueInteger: value.valueWh,
        unit: "wh" as const,
        sourceUpdatedAt: value.sourceUpdatedAt,
        collectedAt,
        quality: "ok" as const,
      });
      repository.upsertDaily([
        {
          source: "xiaomi_home",
          subjectId: "home-main",
          metric: "solar_energy_daily",
          sourceEntityId: today.sourceEntityId,
          date: "2026-10-17",
          valueWh: 0,
          chargeCents: null,
          chargeQuality: "missing",
          sourceUpdatedAt: "2026-10-17T16:00:00Z",
          collectedAt: current,
          quality: "ok",
        },
      ]);
      repository.upsertLatest([
        {
          source: "xiaomi_home",
          subjectId: "home-main",
          metric: "solar_power_now",
          sourceEntityId: power.sourceEntityId,
          valueInteger: power.valueW,
          unit: "w",
          sourceUpdatedAt: power.sourceUpdatedAt,
          collectedAt: current,
          quality: "ok",
        },
      ]);
      const snapshot = () =>
        buildDashboardSnapshot(repository, "home-main", now, {
          gridTtlMs: 21600000,
          xiaomiTtlMs: 300000,
        });
      expect(snapshot().freshness.xiaomi_home.status).toBe("stale");
      repository.upsertLatest([
        row("solar_energy_today", today, "2026-10-16T12:00:00Z"),
        row("solar_energy_month", month, current),
      ]);
      expect(snapshot().summary.solar_energy_today_kwh).toBeNull();
      expect(snapshot().freshness.xiaomi_home.status).toBe("stale");
      repository.upsertLatest([
        row("solar_energy_today", today, "2026-10-17T06:00:00Z"),
      ]);
      expect(snapshot().freshness.xiaomi_home.status).toBe("stale");
      repository.upsertLatest([row("solar_energy_today", today, current)]);
      expect(snapshot().freshness.xiaomi_home.status).toBe("ok");
      expect(snapshot().summary.solar_energy_today_kwh).toBe(
        String(today.valueWh / 1000),
      );
    } finally {
      database.close();
    }
  });

  it("never fabricates an observed zero for the retired power_consumption_p_11_1 rows, and keeps pre-entity days out of the window", async () => {
    const { database } =
      await createDatabaseWithLegacyRetiredSolarRows(temporaryDirectories);
    try {
      const repository = new EnergyRepository(database);
      const solarToday = parseXiaomiEnergyState(
        capture.states.solar_energy_today,
      );
      const collectedAt = "2026-09-01T08:22:05.000Z";
      repository.upsertDaily([
        {
          source: "xiaomi_home",
          subjectId: "home-main",
          metric: "solar_energy_daily",
          sourceEntityId: solarToday.sourceEntityId,
          date: "2026-09-01",
          valueWh: solarToday.valueWh,
          chargeCents: null,
          chargeQuality: "missing",
          sourceUpdatedAt: solarToday.sourceUpdatedAt,
          collectedAt,
          quality: "ok",
        },
      ]);

      const generatedAt = new Date("2026-09-01T09:00:00.000Z");
      const snapshot = buildDashboardSnapshot(
        repository,
        "home-main",
        generatedAt,
        { gridTtlMs: 6 * 60 * 60 * 1_000, xiaomiTtlMs: 5 * 60 * 1_000 },
      );

      expect(
        snapshot.series.solar_daily.some(
          (row) => row.date === "2026-08-30" || row.date === "2026-08-31",
        ),
      ).toBe(false);
      expect(snapshot.series.solar_daily).toEqual([
        expect.objectContaining({
          date: "2026-09-01",
          kwh: expect.any(String),
        }),
      ]);

      const window = snapshot.calendar!.solar_daily_window;
      const august30 = window.cells.find((cell) => cell.date === "2026-08-30");
      const august31 = window.cells.find((cell) => cell.date === "2026-08-31");
      // The window is now full-history (package A), beginning at the first
      // month that has a genuine measurement. Because the retired rows are
      // filtered out before the window is built, the earliest real reading is
      // 2026-09-01, so the retired dates fall outside the window entirely
      // rather than rendering as empty cells. Absent and "missing" both
      // satisfy the real contract; a fabricated observed zero does not, and
      // that is what the series assertion above enforces regardless of span.
      expect(august30).toBeUndefined();
      expect(august31).toBeUndefined();
      expect(window.period_type).toBe("full_history");
      expect(
        window.cells.find((cell) => cell.date === "2026-09-01"),
      ).toMatchObject({ status: "observed" });
    } finally {
      database.close();
    }
  });
});
