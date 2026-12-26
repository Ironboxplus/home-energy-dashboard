import { describe, expect, it } from "vitest";
import capture from "../fixtures/ha-live-capture.json";
import { aggregateTou, checkTouConsistency, describeTouConclusion, TOU_CONSISTENCY_TOLERANCE_WH } from "@/domain/grid-tou";

describe("time-of-use (valley/flat/peak/tip) domain rules", () => {
  it("accepts the real August daily_history rows within the +/-0.05 kWh tolerance", () => {
    const augustRows = capture.states.grid_daily.attributes.daily_history.filter(
      (row) => row.day.startsWith("2026-08") && row.usage !== null && row.valley !== null,
    );
    expect(augustRows.length).toBeGreaterThan(0);
    for (const row of augustRows) {
      const usageWh = Math.round(row.usage! * 1_000);
      const breakdown = {
        valleyWh: Math.round(row.valley! * 1_000),
        flatWh: Math.round(row.flat! * 1_000),
        peakWh: Math.round(row.peak! * 1_000),
        tipWh: Math.round(row.tip! * 1_000),
      };
      const result = checkTouConsistency(breakdown, usageWh);
      expect(result.status).toBe("ok");
      expect(result.diffWh).toBeLessThanOrEqual(TOU_CONSISTENCY_TOLERANCE_WH);
    }
  });

  it("flags a real mismatch beyond the 0.05 kWh tolerance as mismatch, not a silent pass", () => {
    const result = checkTouConsistency({ valleyWh: 1_000, flatWh: 0, peakWh: 0, tipWh: 0 }, 1_100);
    expect(result.status).toBe("mismatch");
    expect(result.diffWh).toBe(100);
  });

  it("keeps a 0.01 kWh rounding drift as ok (measured production drift)", () => {
    const result = checkTouConsistency({ valleyWh: 142_290, flatWh: 0, peakWh: 110_890, tipWh: 0 }, 253_190);
    expect(result.status).toBe("ok");
    expect(result.diffWh).toBe(10);
  });

  it("aggregates the measured August totals into valley 56% / peak 44% with flat/tip excluded", () => {
    const aggregate = aggregateTou([
      { valleyWh: 142_290, flatWh: 0, peakWh: 110_890, tipWh: 0 },
    ]);
    expect(aggregate.valleyWh).toBe(142_290);
    expect(aggregate.peakWh).toBe(110_890);
    expect(aggregate.valleyPercent).toBeCloseTo(56.3, 0);
    expect(aggregate.peakPercent).toBeCloseTo(43.7, 0);
    expect(aggregate.flatPercent).toBe(0);
    expect(aggregate.tipPercent).toBe(0);
  });

  it("returns null percentages and no conclusion when there is no data yet, never fabricating a split", () => {
    const aggregate = aggregateTou([]);
    expect(aggregate.totalWh).toBe(0);
    expect(aggregate.valleyPercent).toBeNull();
    expect(describeTouConclusion(aggregate)).toBeNull();
  });

  it("produces a plain-language conclusion favoring the dominant valley segment", () => {
    const aggregate = aggregateTou([{ valleyWh: 142_290, flatWh: 0, peakWh: 110_890, tipWh: 0 }]);
    expect(describeTouConclusion(aggregate)).toBe("多数用电在谷段，电价更划算");
  });

  it("produces a plain-language conclusion warning when peak dominates", () => {
    const aggregate = aggregateTou([{ valleyWh: 10_000, flatWh: 0, peakWh: 90_000, tipWh: 0 }]);
    expect(describeTouConclusion(aggregate)).toBe("多数用电在峰段，电价较高");
  });
});
