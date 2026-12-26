import { describe, expect, it } from "vitest";
import { guardSolarDailyCandidates, isAuthoritativeSolarDailySourceEntity, isRetiredSolarDailySourceEntity } from "@/domain/solar-daily-guard";

const EXPECTED_ENTITY = "sensor.example_xiaomi_miot_energy_today";
const RETIRED_ENTITY = "sensor.example_xiaomi_home_power_consumption_p_11_1";

describe("guardSolarDailyCandidates", () => {
  it("rejects a candidate whose source entity is not the currently mapped solar_energy_today entity", () => {
    const result = guardSolarDailyCandidates(
      [
        { date: "2026-08-30", valueWh: 0, sourceEntityId: RETIRED_ENTITY, sourceUpdatedAt: "2026-08-30T10:00:00.000Z" },
        { date: "2026-09-01", valueWh: 10_570, sourceEntityId: EXPECTED_ENTITY, sourceUpdatedAt: "2026-09-01T08:00:00.000Z" },
      ],
      [EXPECTED_ENTITY],
      new Map(),
    );

    expect(result.accepted).toEqual([
      { date: "2026-09-01", valueWh: 10_570, sourceEntityId: EXPECTED_ENTITY, sourceUpdatedAt: "2026-09-01T08:00:00.000Z" },
    ]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]).toMatchObject({ reason: "source_entity_mismatch" });
    expect(result.rejected[0]!.candidate.date).toBe("2026-08-30");
  });

  it("rejects every candidate when no entity is currently mapped", () => {
    const result = guardSolarDailyCandidates(
      [{ date: "2026-09-01", valueWh: 10_570, sourceEntityId: EXPECTED_ENTITY, sourceUpdatedAt: "2026-09-01T08:00:00.000Z" }],
      [undefined, undefined],
      new Map(),
    );
    expect(result.accepted).toEqual([]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]).toMatchObject({ reason: "source_entity_mismatch" });
  });

  it("never lets a smaller Recorder change overwrite an already-stored larger same-date value", () => {
    // Same real scenario as production 2026-09-01: the Today entity read 10.57 kWh,
    // but Recorder statistics_during_period only observed the entity from mid-afternoon
    // and reports change=2.76 kWh for the same day.
    const result = guardSolarDailyCandidates(
      [{ date: "2026-09-01", valueWh: 2_760, sourceEntityId: EXPECTED_ENTITY, sourceUpdatedAt: "2026-09-01T23:59:00.000Z" }],
      [EXPECTED_ENTITY],
      new Map([["2026-09-01", 10_570]]),
    );

    expect(result.accepted).toEqual([]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]).toMatchObject({ reason: "recorder_overwrite_guarded" });
    expect(result.rejected[0]!.candidate.valueWh).toBe(2_760);
  });

  it("accepts a candidate that is greater than or equal to the already-stored value for that date", () => {
    const result = guardSolarDailyCandidates(
      [
        { date: "2026-09-01", valueWh: 10_570, sourceEntityId: EXPECTED_ENTITY, sourceUpdatedAt: "2026-09-01T23:59:00.000Z" },
        { date: "2026-09-02", valueWh: 4_200, sourceEntityId: EXPECTED_ENTITY, sourceUpdatedAt: "2026-09-02T12:00:00.000Z" },
      ],
      [EXPECTED_ENTITY],
      new Map([["2026-09-01", 10_570], ["2026-09-02", 1_000]]),
    );
    expect(result.accepted).toHaveLength(2);
    expect(result.rejected).toEqual([]);
  });

  it("accepts a candidate for a date with no prior stored value", () => {
    const result = guardSolarDailyCandidates(
      [{ date: "2026-09-03", valueWh: 500, sourceEntityId: EXPECTED_ENTITY, sourceUpdatedAt: "2026-09-03T09:00:00.000Z" }],
      [EXPECTED_ENTITY],
      new Map([["2026-09-01", 10_570]]),
    );
    expect(result.accepted).toHaveLength(1);
    expect(result.rejected).toEqual([]);
  });

  it("rejects a retired-pattern entity as a defense in depth even if it were ever (mis)configured as the currently mapped entity", () => {
    // The retired suffix must never be authoritative, independent of what the
    // caller passes as "currently mapped" — this is what makes the check safe
    // to reuse at read time (dashboard-snapshot.ts), where there is no
    // "currently mapped entity" comparison to fall back on at all.
    const result = guardSolarDailyCandidates(
      [{ date: "2026-08-30", valueWh: 0, sourceEntityId: RETIRED_ENTITY, sourceUpdatedAt: "2026-08-30T10:00:00.000Z" }],
      [RETIRED_ENTITY],
      new Map(),
    );
    expect(result.accepted).toEqual([]);
    expect(result.rejected[0]).toMatchObject({ reason: "source_entity_mismatch" });
  });
});

describe("isRetiredSolarDailySourceEntity", () => {
  it("flags the known-retired power_consumption_p_11_1 suffix regardless of the redacted prefix", () => {
    expect(isRetiredSolarDailySourceEntity(RETIRED_ENTITY)).toBe(true);
    expect(isRetiredSolarDailySourceEntity("sensor.another_household_power_consumption_p_11_1")).toBe(true);
  });

  it("does not flag the correctly mapped entity", () => {
    expect(isRetiredSolarDailySourceEntity(EXPECTED_ENTITY)).toBe(false);
  });
});

describe("isAuthoritativeSolarDailySourceEntity", () => {
  it("is the single shared decision the ingestion guard and the dashboard snapshot builder both rely on", () => {
    expect(isAuthoritativeSolarDailySourceEntity(EXPECTED_ENTITY, [EXPECTED_ENTITY])).toBe(true);
    expect(isAuthoritativeSolarDailySourceEntity(RETIRED_ENTITY, [RETIRED_ENTITY])).toBe(false);
    expect(isAuthoritativeSolarDailySourceEntity(EXPECTED_ENTITY, [undefined])).toBe(false);
    expect(isAuthoritativeSolarDailySourceEntity(EXPECTED_ENTITY, ["sensor.example_some_other_entity"])).toBe(false);
  });
});
