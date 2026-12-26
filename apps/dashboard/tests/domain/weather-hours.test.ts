import { describe, expect, it } from "vitest";
import {
  summarizeFogWindows,
  summarizeRainWindows,
  summarizeSkyPeriods,
  type WeatherHourPoint,
} from "@/domain/presentation/weather-hours";

const DATE = "2026-09-03";
function hour(hh: number, overrides: Partial<WeatherHourPoint> = {}): WeatherHourPoint {
  return {
    time: `${DATE}T${String(hh).padStart(2, "0")}:00`,
    weatherCode: null,
    precipitationMm: null,
    precipitationProbabilityPct: null,
    visibilityM: null,
    ...overrides,
  };
}

describe("summarizeRainWindows", () => {
  it("returns an empty array for a dry day", () => {
    const points = [hour(8, { precipitationMm: 0 }), hour(9, { precipitationMm: 0 })];
    expect(summarizeRainWindows(points)).toEqual([]);
  });

  it("groups a single contiguous rainy run into one window with its peak amount and max probability", () => {
    const points = [
      hour(6, { precipitationMm: 0 }),
      hour(7, { precipitationMm: 0.5, precipitationProbabilityPct: 40 }),
      hour(8, { precipitationMm: 2.1, precipitationProbabilityPct: 80 }),
      hour(9, { precipitationMm: 0.2, precipitationProbabilityPct: 60 }),
      hour(10, { precipitationMm: 0 }),
    ];
    const windows = summarizeRainWindows(points);
    expect(windows).toHaveLength(1);
    expect(windows[0]).toEqual({ startLabel: "上午6时", endLabel: "上午9时", peakMm: 2.1, maxProbabilityPct: 80 });
  });

  it("reports two separate windows for two rainy runs split by a dry hour", () => {
    const points = [
      hour(7, { precipitationMm: 1 }),
      hour(8, { precipitationMm: 0 }),
      hour(14, { precipitationMm: 3 }),
      hour(15, { precipitationMm: 1 }),
    ];
    const windows = summarizeRainWindows(points);
    expect(windows).toHaveLength(2);
    expect(windows[0]!.startLabel).toBe("上午6时");
    expect(windows[1]!.startLabel).toBe("下午1时");
  });

  it("falls back to the weather code when the precipitation amount itself is missing", () => {
    const points = [hour(20, { precipitationMm: null, weatherCode: 61 })];
    const windows = summarizeRainWindows(points);
    expect(windows).toHaveLength(1);
    expect(windows[0]!.peakMm).toBeNull();
  });

  it("closes a trailing rainy run that runs to the end of the day", () => {
    const points = [hour(22, { precipitationMm: 1 }), hour(23, { precipitationMm: 1 })];
    const windows = summarizeRainWindows(points);
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({ startLabel: "下午9时", endLabel: "下午11时" });
  });
});

describe("summarizeSkyPeriods", () => {
  it("does not bridge missing hours and ends the last hourly interval at next midnight",()=>{
    expect(summarizeSkyPeriods([hour(8,{weatherCode:0}),hour(10,{weatherCode:0}),hour(23,{weatherCode:0})])).toEqual([
      {category:"晴",startLabel:"上午8时",endLabel:"上午9时"},
      {category:"晴",startLabel:"上午10时",endLabel:"上午11时"},
      {category:"晴",startLabel:"下午11时",endLabel:"次日0时"},
    ]);
  });
  it("groups consecutive hours sharing the same 晴/多云/阴/雨 category", () => {
    const points = [
      hour(6, { weatherCode: 0 }),
      hour(7, { weatherCode: 0 }),
      hour(8, { weatherCode: 2 }),
      hour(9, { weatherCode: 61 }),
      hour(10, { weatherCode: 61 }),
    ];
    const periods = summarizeSkyPeriods(points);
    expect(periods).toEqual([
      { category: "晴", startLabel: "上午6时", endLabel: "上午8时" },
      { category: "多云", startLabel: "上午8时", endLabel: "上午9时" },
      { category: "雨", startLabel: "上午9时", endLabel: "上午11时" },
    ]);
  });

  it("treats an overcast or fog code as 阴", () => {
    const periods = summarizeSkyPeriods([hour(6, { weatherCode: 3 }), hour(7, { weatherCode: 45 })]);
    expect(periods).toEqual([{ category: "阴", startLabel: "上午6时", endLabel: "上午8时" }]);
  });

  it("breaks a run rather than guessing across a null/unrecognised code", () => {
    const periods = summarizeSkyPeriods([hour(6, { weatherCode: 0 }), hour(7, { weatherCode: null }), hour(8, { weatherCode: 0 })]);
    expect(periods).toEqual([
      { category: "晴", startLabel: "上午6时", endLabel: "上午7时" },
      { category: "晴", startLabel: "上午8时", endLabel: "上午9时" },
    ]);
  });

  it("returns an empty array when every hour's code is missing", () => {
    expect(summarizeSkyPeriods([hour(6), hour(7)])).toEqual([]);
  });

  it("also breaks a run on a numeric but unrecognised WMO code (distinct from a missing code)", () => {
    // 4 is not a documented WMO weather-interpretation code -- this exercises
    // skyCategoryForCode's final fallback, separate from the null-code path
    // covered above.
    const periods = summarizeSkyPeriods([hour(6, { weatherCode: 0 }), hour(7, { weatherCode: 4 }), hour(8, { weatherCode: 0 })]);
    expect(periods).toEqual([
      { category: "晴", startLabel: "上午6时", endLabel: "上午7时" },
      { category: "晴", startLabel: "上午8时", endLabel: "上午9时" },
    ]);
  });
});

describe("summarizeFogWindows", () => {
  it("groups hours below the 1000m meteorological fog threshold", () => {
    const points = [
      hour(5, { visibilityM: 5_000 }),
      hour(6, { visibilityM: 400 }),
      hour(7, { visibilityM: 800 }),
      hour(8, { visibilityM: 6_000 }),
    ];
    const windows = summarizeFogWindows(points);
    expect(windows).toHaveLength(1);
    expect(windows[0]).toEqual({ startLabel: "上午6时", endLabel: "上午8时", minVisibilityM: 400 });
  });

  it("also groups hours whose weather code is fog (45/48) even if visibility itself is missing", () => {
    const points = [hour(6, { weatherCode: 48, visibilityM: null })];
    const windows = summarizeFogWindows(points);
    expect(windows).toEqual([{ startLabel: "上午6时", endLabel: "上午7时", minVisibilityM: null }]);
  });

  it("returns an empty array on a clear-visibility day", () => {
    expect(summarizeFogWindows([hour(6, { visibilityM: 20_000 }), hour(7, { visibilityM: 18_000 })])).toEqual([]);
  });
});
