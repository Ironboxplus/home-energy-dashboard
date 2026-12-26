import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import capture from "../fixtures/ha-live-capture.json";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import { buildDashboardSnapshot } from "@/server/services/dashboard-snapshot";
import { parseGridMonthlyState } from "@/server/home-assistant/state-grid-adapter";

const temporaryDirectories: string[] = [];

async function freshDatabase(): Promise<{ directory: string; path: string }> {
  const directory = await mkdtemp(join(tmpdir(), "home-energy-snapshot-ext-"));
  temporaryDirectories.push(directory);
  return { directory, path: join(directory, "home-energy.db") };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) =>
        rm(directory, { recursive: true, force: true }).catch(() => undefined),
      ),
  );
});

// See tests/domain/calendar-full-history.test.ts: HA's daily_history is only
// a current-calendar-month window, so this two-month, 62-real-day span
// (matching PLAN_REFACTOR.MD 1.1's production measurement) is seeded
// synthetically here rather than pulled from the single-point-in-time fixture.
function julyAugustDailyRows(collectedAt: string) {
  const rows: Array<{
    source: "state_grid";
    subjectId: string;
    metric: "grid_energy_daily";
    sourceEntityId: string;
    date: string;
    valueWh: number;
    chargeCents: null;
    chargeQuality: "missing";
    sourceUpdatedAt: string;
    collectedAt: string;
    quality: "ok";
  }> = [];
  for (const [monthIndex, days] of [
    [7, 31],
    [8, 31],
  ] as const) {
    for (let day = 1; day <= days; day += 1) {
      const date = `2026-${String(monthIndex).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      rows.push({
        source: "state_grid",
        subjectId: "home-main",
        metric: "grid_energy_daily",
        sourceEntityId: "sensor.redacted_grid_daily",
        date,
        valueWh: day % 3 === 0 ? 0 : 3_000 + day * 10,
        chargeCents: null,
        chargeQuality: "missing",
        sourceUpdatedAt: `${date}T20:00:00.000Z`,
        collectedAt,
        quality: "ok",
      });
    }
  }
  return rows;
}

describe("dashboard snapshot: widened window, TOU, balance, yearly, solar monthly (work package A0/A1)", () => {
  it("returns all 62 real days instead of truncating to 30, with a full_history period_type", async () => {
    const { path } = await freshDatabase();
    const database = createDatabase(path);
    try {
      migrateDatabase(database, join(process.cwd(), "migrations"));
      const repository = new EnergyRepository(database);
      const collectedAt = "2026-09-01T07:00:00.000Z";
      repository.upsertDaily(julyAugustDailyRows(collectedAt));
      const snapshot = buildDashboardSnapshot(
        repository,
        "home-main",
        new Date("2026-09-01T08:00:00.000Z"),
        { gridTtlMs: 21_600_000, xiaomiTtlMs: 300_000 },
      );
      expect(snapshot.series.grid_daily).toHaveLength(62);
      expect(snapshot.calendar?.grid_daily_window.period_type).toBe(
        "full_history",
      );
      expect(
        snapshot.calendar?.grid_daily_window.cells.filter(
          (cell) => cell.status === "observed",
        ),
      ).toHaveLength(62);
    } finally {
      database.close();
    }
  });

  it("round-trips all 7 real settled months of grid_monthly through the public contract", async () => {
    const { path } = await freshDatabase();
    const database = createDatabase(path);
    try {
      migrateDatabase(database, join(process.cwd(), "migrations"));
      const repository = new EnergyRepository(database);
      const collectedAt = "2026-08-30T17:00:10.561Z";
      const monthly = parseGridMonthlyState(capture.states.grid_month_usage);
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
      const snapshot = buildDashboardSnapshot(
        repository,
        "home-main",
        new Date("2026-08-30T17:01:00.000Z"),
        { gridTtlMs: 21_600_000, xiaomiTtlMs: 300_000 },
      );
      expect(snapshot.series.grid_monthly).toHaveLength(7);
      expect(snapshot.series.grid_monthly.at(-1)).toMatchObject({
        month: "2026-07",
        kwh: "39",
        charge_cny: "20.28",
      });
    } finally {
      database.close();
    }
  });

  it("exposes the TOU breakdown series and a valley-dominant monthly aggregate matching the measured August split", async () => {
    const { path } = await freshDatabase();
    const database = createDatabase(path);
    try {
      migrateDatabase(database, join(process.cwd(), "migrations"));
      const repository = new EnergyRepository(database);
      const collectedAt = "2026-09-01T07:00:00.000Z";
      repository.upsertDailyWithTou(
        [
          {
            source: "state_grid",
            subjectId: "home-main",
            metric: "grid_energy_daily",
            sourceEntityId: "sensor.redacted_grid_daily",
            date: "2026-08-31",
            valueWh: 253_180,
            chargeCents: null,
            chargeQuality: "missing",
            sourceUpdatedAt: collectedAt,
            collectedAt,
            quality: "ok",
          },
        ],
        [
          {
            source: "state_grid",
            subjectId: "home-main",
            date: "2026-08-31",
            valleyWh: 142_290,
            flatWh: 0,
            peakWh: 110_890,
            tipWh: 0,
            consistencyStatus: "ok",
            sourceEntityId: "sensor.redacted_grid_daily",
            sourceUpdatedAt: collectedAt,
            collectedAt,
            quality: "ok",
          },
        ],
      );
      const snapshot = buildDashboardSnapshot(
        repository,
        "home-main",
        new Date("2026-09-01T08:00:00.000Z"),
        { gridTtlMs: 21_600_000, xiaomiTtlMs: 300_000 },
      );
      expect(snapshot.series.grid_tou_daily).toHaveLength(1);
      expect(snapshot.series.grid_tou_daily?.[0]).toMatchObject({
        date: "2026-08-31",
        valley_kwh: "142.29",
        peak_kwh: "110.89",
        consistency_status: "ok",
      });
      expect(snapshot.tou?.month).toBe("2026-08");
      expect(snapshot.tou?.valley_percent).toBeGreaterThan(
        snapshot.tou?.peak_percent ?? 0,
      );
      expect(snapshot.tou?.flat_kwh).toBe("0");
    } finally {
      database.close();
    }
  });

  it("exposes the account balance with normal severity for a synthetic no-owe, no-penalty balance", async () => {
    const { path } = await freshDatabase();
    const database = createDatabase(path);
    try {
      migrateDatabase(database, join(process.cwd(), "migrations"));
      const repository = new EnergyRepository(database);
      const collectedAt = "2026-09-01T07:00:00.000Z";
      repository.upsertGridBalance({
        source: "state_grid",
        subjectId: "home-main",
        balanceCents: 12_850,
        historyOweCents: 0,
        penaltyCents: 0,
        balanceDate: "2026-09-01",
        accountType: "prepaid",
        sourceEntityId: "sensor.redacted_grid_balance",
        sourceUpdatedAt: collectedAt,
        collectedAt,
        quality: "ok",
      });
      const snapshot = buildDashboardSnapshot(
        repository,
        "home-main",
        new Date("2026-09-01T08:00:00.000Z"),
        { gridTtlMs: 21_600_000, xiaomiTtlMs: 300_000 },
      );
      expect(snapshot.account).toMatchObject({
        balance_cny: "128.5",
        severity: "normal",
        balance_date: "2026-09-01",
      });
    } finally {
      database.close();
    }
  });

  it("escalates account severity to warning for a real positive owe amount", async () => {
    const { path } = await freshDatabase();
    const database = createDatabase(path);
    try {
      migrateDatabase(database, join(process.cwd(), "migrations"));
      const repository = new EnergyRepository(database);
      const collectedAt = "2026-09-01T07:00:00.000Z";
      repository.upsertGridBalance({
        source: "state_grid",
        subjectId: "home-main",
        balanceCents: -1_000,
        historyOweCents: 1_550,
        penaltyCents: 0,
        balanceDate: "2026-09-01",
        accountType: "prepaid",
        sourceEntityId: "sensor.redacted_grid_balance",
        sourceUpdatedAt: collectedAt,
        collectedAt,
        quality: "ok",
      });
      const snapshot = buildDashboardSnapshot(
        repository,
        "home-main",
        new Date("2026-09-01T08:00:00.000Z"),
        { gridTtlMs: 21_600_000, xiaomiTtlMs: 300_000 },
      );
      expect(snapshot.account?.severity).toBe("warning");
    } finally {
      database.close();
    }
  });

  it("exposes yearly cumulative usage/charge and inverter temperature", async () => {
    const { path } = await freshDatabase();
    const database = createDatabase(path);
    try {
      migrateDatabase(database, join(process.cwd(), "migrations"));
      const repository = new EnergyRepository(database);
      const collectedAt = "2026-09-01T07:00:00.000Z";
      repository.upsertLatest([
        {
          source: "state_grid",
          subjectId: "home-main",
          metric: "grid_energy_year_current",
          sourceEntityId: "sensor.redacted_grid_energy_year",
          valueInteger: 600_000,
          unit: "wh",
          sourceUpdatedAt: collectedAt,
          collectedAt,
          quality: "ok",
        },
        {
          source: "state_grid",
          subjectId: "home-main",
          metric: "grid_charge_year_current",
          sourceEntityId: "sensor.redacted_grid_charge_year",
          valueInteger: 31_200,
          unit: "cents",
          sourceUpdatedAt: collectedAt,
          collectedAt,
          quality: "ok",
        },
        {
          source: "xiaomi_home",
          subjectId: "home-main",
          metric: "inverter_temperature",
          sourceEntityId: "sensor.redacted_inverter_temperature",
          valueInteger: 512,
          unit: "celsius_tenths",
          sourceUpdatedAt: collectedAt,
          collectedAt,
          quality: "ok",
        },
      ]);
      const snapshot = buildDashboardSnapshot(
        repository,
        "home-main",
        new Date("2026-09-01T08:00:00.000Z"),
        { gridTtlMs: 21_600_000, xiaomiTtlMs: 300_000 },
      );
      expect(snapshot.yearly).toMatchObject({
        grid_energy_year_kwh: "600",
        grid_charge_year_cny: "312",
      });
      expect(snapshot.inverter).toMatchObject({ temperature_c: "51.2" });
    } finally {
      database.close();
    }
  });

  it("exposes solar_monthly once the Miot Energy Month value has been snapshotted", async () => {
    const { path } = await freshDatabase();
    const database = createDatabase(path);
    try {
      migrateDatabase(database, join(process.cwd(), "migrations"));
      const repository = new EnergyRepository(database);
      const collectedAt = "2026-09-01T07:00:00.000Z";
      repository.upsertMonthly([
        {
          source: "xiaomi_home",
          subjectId: "home-main",
          metric: "solar_energy_monthly",
          sourceEntityId: "sensor.redacted_xiaomi_energy_month",
          month: "2026-09",
          valueInteger: 10_570,
          unit: "wh",
          sourceUpdatedAt: collectedAt,
          collectedAt,
          quality: "ok",
        },
      ]);
      const snapshot = buildDashboardSnapshot(
        repository,
        "home-main",
        new Date("2026-09-01T08:00:00.000Z"),
        { gridTtlMs: 21_600_000, xiaomiTtlMs: 300_000 },
      );
      expect(snapshot.series.solar_monthly).toEqual([
        { month: "2026-09", kwh: "10.57", source_updated_at: collectedAt },
      ]);
    } finally {
      database.close();
    }
  });

  // Before this package, energy_monthly only ever held state_grid rows, so
  // reading it unfiltered into the state_grid freshness bucket was correct by
  // coincidence. Snapshotting solar_energy_monthly (xiaomi_home) into the same
  // table every refresh cycle turns that coincidence into a masked failure: an
  // always-fresh Xiaomi row makes hours-stale grid collection read "ok". That
  // also suppresses the route's background retry, which only fires when a
  // freshness status is not "ok" — so the fault hides itself and then blocks
  // its own recovery.
  it("does not let a fresh xiaomi solar_energy_monthly row mask stale state_grid freshness", async () => {
    const { path } = await freshDatabase();
    const database = createDatabase(path);
    try {
      migrateDatabase(database, join(process.cwd(), "migrations"));
      const repository = new EnergyRepository(database);
      const generatedAt = new Date("2026-09-01T10:42:33.504Z");
      const staleGridCollectedAt = "2026-09-01T03:44:33.504Z";
      const freshSolarCollectedAt = "2026-09-01T10:40:33.504Z";

      repository.upsertDaily([
        {
          source: "state_grid",
          subjectId: "home-main",
          metric: "grid_energy_daily",
          sourceEntityId: "sensor.redacted_grid_daily",
          date: "2026-08-31",
          valueWh: 4_200,
          chargeCents: null,
          chargeQuality: "missing",
          sourceUpdatedAt: staleGridCollectedAt,
          collectedAt: staleGridCollectedAt,
          quality: "ok",
        },
      ]);
      repository.upsertMonthly([
        {
          source: "state_grid",
          subjectId: "home-main",
          metric: "grid_energy_monthly",
          sourceEntityId: "sensor.redacted_grid_month",
          month: "2026-08",
          valueInteger: 253_190,
          unit: "wh",
          sourceUpdatedAt: staleGridCollectedAt,
          collectedAt: staleGridCollectedAt,
          quality: "ok",
        },
        {
          source: "xiaomi_home",
          subjectId: "home-main",
          metric: "solar_energy_monthly",
          sourceEntityId: "sensor.redacted_xiaomi_energy_month",
          month: "2026-09",
          valueInteger: 10_570,
          unit: "wh",
          sourceUpdatedAt: freshSolarCollectedAt,
          collectedAt: freshSolarCollectedAt,
          quality: "ok",
        },
      ]);
      // The inverter really is reporting normally; only the grid is stale.
      // That is the production shape this masking hid.
      repository.upsertLatest([
        {
          source: "xiaomi_home",
          subjectId: "home-main",
          metric: "solar_energy_today",
          sourceEntityId: "sensor.redacted_xiaomi_energy_today",
          valueInteger: 10_570,
          unit: "wh",
          sourceUpdatedAt: freshSolarCollectedAt,
          collectedAt: freshSolarCollectedAt,
          quality: "ok",
        },
        {
          source: "xiaomi_home",
          subjectId: "home-main",
          metric: "solar_energy_month",
          sourceEntityId: "sensor.redacted_xiaomi_energy_month",
          valueInteger: 10_570,
          unit: "wh",
          sourceUpdatedAt: freshSolarCollectedAt,
          collectedAt: freshSolarCollectedAt,
          quality: "ok",
        },
        {
          source: "xiaomi_home",
          subjectId: "home-main",
          metric: "solar_power_now",
          sourceEntityId: "sensor.redacted_xiaomi_power",
          valueInteger: 420,
          unit: "w",
          sourceUpdatedAt: freshSolarCollectedAt,
          collectedAt: freshSolarCollectedAt,
          quality: "ok",
        },
      ]);

      const snapshot = buildDashboardSnapshot(
        repository,
        "home-main",
        generatedAt,
        { gridTtlMs: 21_600_000, xiaomiTtlMs: 300_000 },
      );

      // 7h old against a 6h TTL: genuinely stale, and it must say so.
      expect(snapshot.freshness.state_grid.status).not.toBe("ok");
      // The receipt must come from a grid row, never from the Xiaomi row that
      // happens to share the energy_monthly table.
      expect(snapshot.freshness.state_grid.collected_at).toBe(
        staleGridCollectedAt,
      );
      // The Xiaomi bucket is genuinely fresh and must be unaffected.
      expect(snapshot.freshness.xiaomi_home.status).toBe("ok");
    } finally {
      database.close();
    }
  });

  it("keeps all pre-existing v1 fields intact when the snapshot is empty of the new A0 data (additive, no breakage)", async () => {
    const { path } = await freshDatabase();
    const database = createDatabase(path);
    try {
      migrateDatabase(database, join(process.cwd(), "migrations"));
      const repository = new EnergyRepository(database);
      const snapshot = buildDashboardSnapshot(
        repository,
        "home-main",
        new Date("2026-09-01T08:00:00.000Z"),
        { gridTtlMs: 21_600_000, xiaomiTtlMs: 300_000 },
      );
      expect(snapshot.schema_version).toBe("1.0");
      expect(snapshot.summary.grid_yesterday_kwh).toBeNull();
      expect(snapshot.series.grid_daily).toEqual([]);
      expect(snapshot.account?.balance_cny ?? null).toBeNull();
      expect(snapshot.yearly?.grid_energy_year_kwh ?? null).toBeNull();
      expect(snapshot.inverter?.temperature_c ?? null).toBeNull();
    } finally {
      database.close();
    }
  });
});
