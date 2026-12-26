import { describe, expect, it } from "vitest";
import {
  aggregateHourlyGhiToDaily,
  buildMonthlyEstimates,
  calibrationTierFor,
  clearSkyEfficiencyPercent,
  conditionLabel,
  daysUntilMeasuredMode,
  daysUntilSeasonalMode,
  estimateAnnualKwh,
  fitLinearRegression,
  fitSeasonalModel,
  formatKwh,
  predictKwh,
  radiationBand,
  seasonalGhiForMonth,
} from "@/domain/solar-forecast";

describe("solar forecast daily aggregation guard", () => {
  it("counts measured radiation hours, not timestamps or duplicated hours",()=>{
    const points=Array.from({length:24},(_,hour)=>({time:`2026-09-01T${String(hour).padStart(2,"0")}:00`,ghi:hour===12?500:null,cloudCover:null}));
    expect(aggregateHourlyGhiToDaily(points)).toEqual([]);
    expect(aggregateHourlyGhiToDaily(Array.from({length:24},()=>points[12]!))).toEqual([]);
    expect(aggregateHourlyGhiToDaily(points.map(p=>({...p,ghi:200})))[0]).toMatchObject({hoursCounted:24,cloudCoverAvg:null});
  });
  it("keeps a day only when it has at least 20 hourly points and a positive GHI sum (ports the API-gap filter)", () => {
    const fullDay = Array.from({ length: 24 }, (_, hour) => ({
      time: `2026-09-01T${String(hour).padStart(2, "0")}:00`,
      ghi: hour >= 6 && hour <= 18 ? 200 : 0,
      cloudCover: 10,
    }));
    // A gapped day: only 12 hourly points reported (an API gap), must be dropped even though the sum is positive.
    const gappedDay = Array.from({ length: 12 }, (_, hour) => ({
      time: `2026-09-02T${String(hour).padStart(2, "0")}:00`,
      ghi: 200,
      cloudCover: 10,
    }));
    // An all-null/zero day: 24 points but zero total, must be dropped.
    const zeroDay = Array.from({ length: 24 }, (_, hour) => ({
      time: `2026-09-03T${String(hour).padStart(2, "0")}:00`,
      ghi: null,
      cloudCover: 0,
    }));
    const result = aggregateHourlyGhiToDaily([...fullDay, ...gappedDay, ...zeroDay]);
    expect(result.map((row) => row.date)).toEqual(["2026-09-01"]);
    expect(result[0]!.hoursCounted).toBe(24);
    // Sum of GHI across the 13 daylight hours (200 W/m^2 each) / 1000 = 2.6 kWh/m^2.
    expect(result[0]!.ghiKwhM2).toBeCloseTo(2.6, 6);
  });
});

describe("solar forecast linear regression (least squares)", () => {
  it("recovers an exact proportional relationship (hand-computed: y = 2x)", () => {
    const regression = fitLinearRegression([
      { date: "2026-09-01", ghiKwhM2: 1, measuredKwh: 2 },
      { date: "2026-09-02", ghiKwhM2: 2, measuredKwh: 4 },
      { date: "2026-09-03", ghiKwhM2: 3, measuredKwh: 6 },
    ]);
    expect(regression).not.toBeNull();
    expect(regression!.slope).toBeCloseTo(2, 9);
    expect(regression!.intercept).toBeCloseTo(0, 9);
    expect(regression!.r2).toBeCloseTo(1, 9);
    expect(regression!.sampleCount).toBe(3);
  });

  it("matches the textbook hand-computed regression for x=[1..5], y=[2,4,5,4,5]", () => {
    // Known values: mean x=3, mean y=4, Sxy=6, Sxx=10 -> slope=0.6, intercept=2.2, R^2=0.6.
    const regression = fitLinearRegression([
      { date: "d1", ghiKwhM2: 1, measuredKwh: 2 },
      { date: "d2", ghiKwhM2: 2, measuredKwh: 4 },
      { date: "d3", ghiKwhM2: 3, measuredKwh: 5 },
      { date: "d4", ghiKwhM2: 4, measuredKwh: 4 },
      { date: "d5", ghiKwhM2: 5, measuredKwh: 5 },
    ]);
    expect(regression!.slope).toBeCloseTo(0.6, 9);
    expect(regression!.intercept).toBeCloseTo(2.2, 9);
    expect(regression!.r2).toBeCloseTo(0.6, 9);
  });

  it("refuses to fit with fewer than two samples instead of fabricating a factor", () => {
    expect(fitLinearRegression([])).toBeNull();
    expect(fitLinearRegression([{ date: "d1", ghiKwhM2: 3, measuredKwh: 6 }])).toBeNull();
  });

  it("never predicts negative generation", () => {
    const regression = { slope: 1, intercept: -5, r2: 0.5, sampleCount: 10 };
    expect(predictKwh(regression, 0)).toBe(0);
    expect(predictKwh(regression, 10)).toBeCloseTo(5, 9);
  });
});

describe("calibration degradation ladder", () => {
  it("stays in conditions-only mode below 7 completed samples", () => {
    expect(calibrationTierFor(0)).toBe("conditions");
    expect(calibrationTierFor(6)).toBe("conditions");
    expect(daysUntilMeasuredMode(0)).toBe(7);
    expect(daysUntilMeasuredMode(6)).toBe(1);
  });

  it("upgrades to measured kWh mode at 7 samples and seasonal mode at 30", () => {
    expect(calibrationTierFor(7)).toBe("measured");
    expect(calibrationTierFor(29)).toBe("measured");
    expect(daysUntilMeasuredMode(7)).toBeNull();
    expect(daysUntilSeasonalMode(7)).toBe(23);
    expect(calibrationTierFor(30)).toBe("seasonal");
    expect(daysUntilSeasonalMode(30)).toBeNull();
  });
});

describe("seasonal radiation model (R_avg + R_amp*cos(2pi(month-6)/12))", () => {
  it("falls back to a flat heuristic when fewer than two distinct months are observed", () => {
    const model = fitSeasonalModel([{ month: 7, value: 5 }, { month: 7, value: 6 }]);
    expect(model.fitted).toBe(false);
    expect(model.rAvg).toBeCloseTo(5.5, 9);
    expect(model.rAmp).toBeCloseTo(5.5 * 0.55, 9);
  });

  it("solves the closed-form least squares fit exactly for a perfect cosine signal", () => {
    // Construct data with a known R_avg=4, R_amp=2 at phase 6, sampled exactly at the model.
    const trueAvg = 4;
    const trueAmp = 2;
    const months = [3, 6, 9, 12];
    const monthlyMeans = months.map((month) => ({
      month,
      value: trueAvg + trueAmp * Math.cos((2 * Math.PI * (month - 6)) / 12),
    }));
    const model = fitSeasonalModel(monthlyMeans);
    expect(model.fitted).toBe(true);
    expect(model.rAvg).toBeCloseTo(trueAvg, 6);
    expect(model.rAmp).toBeCloseTo(trueAmp, 6);
    expect(seasonalGhiForMonth(model, 6)).toBeCloseTo(trueAvg + trueAmp, 6);
  });
});

describe("monthly/annual estimate composition", () => {
  it("uses observed monthly means where available and the seasonal model elsewhere, then sums a calendar-weighted annual estimate", () => {
    const seasonal = { rAvg: 3, rAmp: 1.5, phase: 6 as const, fitted: true };
    const regression = { slope: 5, intercept: 0, r2: 0.9, sampleCount: 30 };
    const observed = [{ month: 9, value: 4 }];
    const monthly = buildMonthlyEstimates(observed, seasonal, regression);
    expect(monthly).toHaveLength(12);
    const september = monthly.find((row) => row.month === 9)!;
    expect(september.source).toBe("observed");
    expect(september.ghiKwhM2).toBe(4);
    expect(september.predictedKwh).toBeCloseTo(20, 9);
    const january = monthly.find((row) => row.month === 1)!;
    expect(january.source).toBe("modeled");
    expect(january.ghiKwhM2).toBeCloseTo(seasonalGhiForMonth(seasonal, 1), 9);
    const annual = estimateAnnualKwh(monthly);
    const expectedAnnual = monthly.reduce((sum, row, index) => sum + row.predictedKwh * [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][index], 0);
    expect(annual).toBeCloseTo(expectedAnnual, 9);
    expect(annual).toBeGreaterThan(0);
  });
});

describe("radiation banding and clear-sky efficiency (non-color-only cues)", () => {
  it("classifies high/mid/low bands by ratio to the period maximum", () => {
    expect(radiationBand(8, 10)).toBe("high");
    expect(radiationBand(5, 10)).toBe("mid");
    expect(radiationBand(1, 10)).toBe("low");
    expect(radiationBand(5, 0)).toBe("low");
  });

  it("computes a clamped clear-sky efficiency percentage and refuses tiny denominators", () => {
    expect(clearSkyEfficiencyPercent(400, 800)).toBeCloseTo(50, 9);
    expect(clearSkyEfficiencyPercent(900, 800)).toBe(100);
    expect(clearSkyEfficiencyPercent(5, 5)).toBeNull();
  });

  it("labels plain-language sky conditions from average cloud cover", () => {
    expect(conditionLabel(5)).toBe("晴");
    expect(conditionLabel(35)).toBe("少云");
    expect(conditionLabel(65)).toBe("多云");
    expect(conditionLabel(90)).toBe("阴");
  });
});

describe("kWh display formatting", () => {
  it("rounds to two decimals and trims trailing zeros like the rest of the app's decimal-string convention", () => {
    expect(formatKwh(12)).toBe("12");
    expect(formatKwh(12.3)).toBe("12.3");
    expect(formatKwh(12.345)).toBe("12.35");
    expect(formatKwh(0)).toBe("0");
    expect(formatKwh(-0.004)).toBe("0");
  });
});
