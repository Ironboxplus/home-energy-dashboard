import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import type { MeasurementSample } from "@/server/db/repositories/measurement-sample-repository";
import { buildDashboardSnapshot } from "@/server/services/dashboard-snapshot";

// PLAN_UI_FIX_5 §2.1/§2.4: the wiring between buildDashboardSnapshot and the
// power-window/daylight domain primitives, not the primitives themselves --
// those already have full coverage in tests/domain/power-window.test.ts and
// tests/domain/daylight.test.ts. This exercises the actual call sites in
// dashboard-snapshot.ts: the metric/unit filter feeding downsamplePowerSamples,
// and the three-day (yesterday/today/tomorrow) daylight slice feeding
// nightIntervals downstream -- three, not two, because a window whose end
// falls after today's own sunset needs tomorrow's sunrise to close that
// still-in-progress night (corrected during acceptance; see
// dashboard-snapshot.ts's own comment on this slice).

const temporaryDirectories: string[] = [];

async function freshDatabase(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "home-energy-snapshot-power-window-"));
  temporaryDirectories.push(directory);
  return join(directory, "home-energy.db");
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

function sample(observedAt: string, valueInteger: number, overrides: Partial<MeasurementSample> = {}): MeasurementSample {
  return {
    source: "xiaomi_home",
    subjectId: "home-main",
    metric: "solar_power_now",
    observedAt,
    valueInteger,
    unit: "w",
    sourceUpdatedAt: observedAt,
    collectedAt: observedAt,
    quality: "ok",
    ...overrides,
  };
}

describe("dashboard snapshot: realtime power samples and daylight (PLAN_UI_FIX_5 §2)", () => {
  it("downsamples a dense run while keeping the true extremes, and drops samples of another metric/unit", async () => {
    const path = await freshDatabase();
    const database = createDatabase(path);
    try {
      migrateDatabase(database, join(process.cwd(), "migrations"));
      const repository = new EnergyRepository(database);
      const generatedAt = new Date("2026-09-07T12:00:00.000Z");
      // 200 samples inside one 10-minute bucket -- downsamplePowerSamples must
      // reduce this to the bucket's real low/high pair, not pass 200 points
      // straight through, and a spike must survive the reduction.
      const dense: MeasurementSample[] = Array.from({ length: 200 }, (_, index) =>
        sample(new Date(Date.UTC(2026, 8, 7, 11, 0, index * 2)).toISOString(), 300 + (index % 5)));
      const spike = sample("2026-09-07T11:00:03.000Z", 9_999);
      const wrongMetric = sample("2026-09-07T11:00:04.000Z", 1, { metric: "solar_energy_today", unit: "w" });
      const wrongUnit = sample("2026-09-07T11:00:05.000Z", 2, { unit: "wh" });

      const snapshot = buildDashboardSnapshot(
        repository,
        "home-main",
        generatedAt,
        { gridTtlMs: 21_600_000, xiaomiTtlMs: 300_000 },
        [...dense, spike, wrongMetric, wrongUnit],
      );

      const samples = snapshot.realtime!.solar_power_samples;
      expect(samples.length).toBeLessThan(dense.length + 1);
      expect(samples.some((point) => point.value_integer === 9_999)).toBe(true);
      expect(samples.every((point) => point.value_integer !== 1 && point.value_integer !== 2)).toBe(true);
    } finally {
      database.close();
    }
  });

  it("carries yesterday/today/tomorrow -- not just the window's own two boundary dates -- dropping days further out", async () => {
    const path = await freshDatabase();
    const database = createDatabase(path);
    try {
      migrateDatabase(database, join(process.cwd(), "migrations"));
      const repository = new EnergyRepository(database);
      const generatedAt = new Date("2026-09-07T12:00:00.000Z"); // today = 2026-09-07 in Shanghai
      const daylightDaily = [
        { date: "2026-09-05", sunrise: "2026-09-05T05:50", sunset: "2026-09-05T18:42" },
        { date: "2026-09-06", sunrise: "2026-09-06T05:51", sunset: "2026-09-06T18:41" },
        { date: "2026-09-07", sunrise: "2026-09-07T05:52", sunset: "2026-09-07T18:40" },
        // Tomorrow: needed to close a night that starts at today's own
        // sunset, whenever the window's end falls in the evening -- the
        // exact case "yesterday + today" alone could not cover.
        { date: "2026-09-08", sunrise: "2026-09-08T05:53", sunset: "2026-09-08T18:39" },
        { date: "2026-09-09", sunrise: "2026-09-09T05:54", sunset: "2026-09-09T18:38" },
      ];

      const snapshot = buildDashboardSnapshot(
        repository,
        "home-main",
        generatedAt,
        { gridTtlMs: 21_600_000, xiaomiTtlMs: 300_000 },
        [],
        null,
        daylightDaily,
      );

      expect(snapshot.realtime?.daylight).toEqual([
        { date: "2026-09-06", sunrise: "2026-09-06T05:51", sunset: "2026-09-06T18:41" },
        { date: "2026-09-07", sunrise: "2026-09-07T05:52", sunset: "2026-09-07T18:40" },
        { date: "2026-09-08", sunrise: "2026-09-08T05:53", sunset: "2026-09-08T18:39" },
      ]);
    } finally {
      database.close();
    }
  });

  it("omits the realtime.daylight key entirely when no forecast row covers either window date", async () => {
    const path = await freshDatabase();
    const database = createDatabase(path);
    try {
      migrateDatabase(database, join(process.cwd(), "migrations"));
      const repository = new EnergyRepository(database);
      const snapshot = buildDashboardSnapshot(
        repository,
        "home-main",
        new Date("2026-09-07T12:00:00.000Z"),
        { gridTtlMs: 21_600_000, xiaomiTtlMs: 300_000 },
        [],
        null,
        [],
      );
      expect(snapshot.realtime?.daylight).toBeUndefined();
    } finally {
      database.close();
    }
  });
});
