import { describe, expect, it } from "vitest";
import {
  weatherCodeIsFog,
  weatherCodeIsPrecipitation,
  weatherCodeToIconTag,
  weatherCodeToLabel,
} from "@/domain/presentation/weather-code";

describe("weatherCodeToIconTag / weatherCodeToLabel (WMO 4677/4680 ranges)", () => {
  it("returns unknown/— for a null code, never guessing", () => {
    expect(weatherCodeToIconTag(null)).toBe("unknown");
    expect(weatherCodeToLabel(null)).toBe("—");
  });

  it("returns unknown/— for a code outside every documented WMO range, never guessing", () => {
    expect(weatherCodeToIconTag(42)).toBe("unknown");
    expect(weatherCodeToLabel(42)).toBe("—");
  });

  it.each([
    [0, "clear", "晴"],
    [1, "partly-cloudy", "少云"],
    [2, "partly-cloudy", "少云"],
    [3, "cloudy", "阴"],
    [45, "fog", "有雾"],
    [48, "fog", "有雾"],
    [51, "drizzle", "毛毛雨"],
    [55, "drizzle", "毛毛雨"],
    [57, "drizzle", "毛毛雨"],
    [61, "rain", "雨"],
    [65, "rain", "雨"],
    [67, "rain", "雨"],
    [71, "snow", "雪"],
    [75, "snow", "雪"],
    [77, "snow", "雪"],
    [80, "showers", "阵雨"],
    [81, "showers", "阵雨"],
    [82, "showers", "阵雨"],
    [85, "snow-showers", "阵雪"],
    [86, "snow-showers", "阵雪"],
    [95, "thunderstorm", "雷阵雨"],
    [96, "thunderstorm", "雷阵雨"],
    [99, "thunderstorm", "雷阵雨"],
  ])("maps WMO code %i to tag %s / label %s", (code, tag, label) => {
    expect(weatherCodeToIconTag(code)).toBe(tag);
    expect(weatherCodeToLabel(code)).toBe(label);
  });
});

describe("weatherCodeIsPrecipitation", () => {
  it("is true for drizzle, rain, snow, showers and thunderstorm codes", () => {
    for (const code of [51, 61, 71, 80, 85, 95]) expect(weatherCodeIsPrecipitation(code)).toBe(true);
  });

  it("is false for clear, cloud and fog codes, and for a null code", () => {
    for (const code of [0, 1, 3, 45]) expect(weatherCodeIsPrecipitation(code)).toBe(false);
    expect(weatherCodeIsPrecipitation(null)).toBe(false);
  });
});

describe("weatherCodeIsFog", () => {
  it("is true only for 45/48", () => {
    expect(weatherCodeIsFog(45)).toBe(true);
    expect(weatherCodeIsFog(48)).toBe(true);
    expect(weatherCodeIsFog(3)).toBe(false);
    expect(weatherCodeIsFog(null)).toBe(false);
  });
});
