import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import { parseXiaomiEnergyState, parseXiaomiPowerState } from "@/server/home-assistant/xiaomi-energy-adapter";
import { buildDashboardSnapshot } from "@/server/services/dashboard-snapshot";
import { storageUnit } from "@/domain/energy";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

describe("small inverter missing fallback coverage", () => {
  it("parses small_inverter_missing from HA attributes without altering values", () => {
    const power = parseXiaomiPowerState({
      entity_id: "sensor.ni_bian_qi_he_ji_gong_lu",
      state: "238",
      last_updated: "2026-12-17T11:33:56.000Z",
      attributes: { unit_of_measurement: "W", device_class: "power", small_inverter_missing: true },
    });
    expect(power.valueW).toBe(238);
    expect(power.smallInverterMissing).toBe(true);

    const energy = parseXiaomiEnergyState({
      entity_id: "sensor.ni_bian_qi_he_ji_ben_yue_fa_dian",
      state: "75.26",
      last_updated: "2026-12-17T11:33:56.000Z",
      attributes: { unit_of_measurement: "kWh", device_class: "energy", small_inverter_missing: true },
    });
    expect(energy.valueWh).toBe(75_260);
    expect(energy.smallInverterMissing).toBe(true);

    const full = parseXiaomiPowerState({
      entity_id: "sensor.ni_bian_qi_he_ji_gong_lu",
      state: "240",
      last_updated: "2026-12-17T11:34:00.000Z",
      attributes: { unit_of_measurement: "W", device_class: "power", small_inverter_missing: false },
    });
    expect(full.smallInverterMissing).toBeUndefined();
  });

  it("exposes inverter.small_inverter_missing on DashboardSnapshot while keeping xiaomi_home freshness ok", async () => {
    const dir = await mkdtemp(join(tmpdir(), "home-energy-partial-inverter-"));
    tempDirs.push(dir);
    const db = createDatabase(join(dir, "energy.db"));
    try {
      migrateDatabase(db, resolve(process.cwd(), "migrations"));
      const repo = new EnergyRepository(db);
      const now = new Date("2026-12-17T11:35:00.000Z");
      const iso = now.toISOString();
      repo.upsertLatest([
        { source: "xiaomi_home", subjectId: "home-main", metric: "solar_power_now", sourceEntityId: "sensor.p", valueInteger: 238, unit: storageUnit.watts, sourceUpdatedAt: iso, collectedAt: iso, quality: "ok" },
        { source: "xiaomi_home", subjectId: "home-main", metric: "solar_energy_today", sourceEntityId: "sensor.t", valueInteger: 3820, unit: storageUnit.wh, sourceUpdatedAt: iso, collectedAt: iso, quality: "ok" },
        { source: "xiaomi_home", subjectId: "home-main", metric: "solar_energy_month", sourceEntityId: "sensor.m", valueInteger: 75260, unit: storageUnit.wh, sourceUpdatedAt: iso, collectedAt: iso, quality: "ok" },
      ]);
      repo.upsertSolarInverterCoverage("home-main", true, iso);
      const snap = buildDashboardSnapshot(repo, "home-main", now, { gridTtlMs: 86_400_000, xiaomiTtlMs: 300_000 });
      expect(snap.freshness.xiaomi_home.status).toBe("ok");
      expect(snap.summary.solar_energy_month_kwh).toBe("75.26");
      expect(snap.inverter?.small_inverter_missing).toBe(true);

      repo.upsertSolarInverterCoverage("home-main", false, iso);
      const snapFull = buildDashboardSnapshot(repo, "home-main", now, { gridTtlMs: 86_400_000, xiaomiTtlMs: 300_000 });
      expect(snapFull.inverter?.small_inverter_missing).toBe(false);
    } finally {
      db.close();
    }
  });
});
