import { describe, expect, it } from "vitest";
import {
  forecastDeltaHeadline,
  forecastDeltaLabel,
  forecastDeltaPercent,
  showsPredictedKwh,
} from "@/features/solar-forecast/forecast-mode";

// forecast-mode.ts lives under src/features/** (not coverage-gated by
// vitest.config.ts), but it carries the exact label/number pairing that let
// PLAN_UI_FIX_3 §10's real bug happen -- worth a real unit test even though
// nothing enforces it. Kept under tests/domain/ to match this repo's
// solar-forecast*.test.ts naming convention.

function source(
  mode: "conditions" | "measured" | "seasonal",
  radiationDeltaPct: number | null,
  generationDeltaPct: number | null,
) {
  return {
    mode,
    radiation_delta_pct: radiationDeltaPct,
    generation_delta_pct: generationDeltaPct,
  };
}

describe("forecastDeltaLabel (PLAN_UI_FIX_3 §10 seam)", () => {
  it("says 明天发电比今天 once a regression exists (measured/seasonal)", () => {
    expect(forecastDeltaLabel(source("measured", 24.69, 11.8))).toBe(
      "明天发电比今天",
    );
    expect(forecastDeltaLabel(source("seasonal", 24.69, 11.8))).toBe(
      "明天发电比今天",
    );
  });

  it("says 明天日照比今天, not 发电, in conditions mode (no 度 figure to back 发电 up)", () => {
    expect(forecastDeltaLabel(source("conditions", 24.69, null))).toBe(
      "明天日照比今天",
    );
    expect(forecastDeltaLabel(source("conditions", 24.69, null))).not.toContain(
      "发电",
    );
  });

  it("falls back to the conditions-tier wording for a null source", () => {
    expect(forecastDeltaLabel(null)).toBe("明天日照比今天");
  });
});

describe("forecastDeltaPercent (PLAN_UI_FIX_3 §10 seam)", () => {
  it("resolves to generation_delta_pct once a regression exists -- the production case: 24.69% radiation vs 11.8% generation", () => {
    expect(forecastDeltaPercent(source("measured", 24.69, 11.8))).toBe(11.8);
    expect(forecastDeltaPercent(source("seasonal", 24.69, 11.8))).toBe(11.8);
  });

  it("resolves to radiation_delta_pct in conditions mode", () => {
    expect(forecastDeltaPercent(source("conditions", 24.69, null))).toBe(24.69);
  });

  it("is null for a null source", () => {
    expect(forecastDeltaPercent(null)).toBeNull();
  });

  it("feeds forecastDeltaHeadline the number that matches forecastDeltaLabel's wording", () => {
    const measured = source("measured", 24.69, 11.8);
    expect(forecastDeltaLabel(measured)).toBe("明天发电比今天");
    expect(forecastDeltaHeadline(forecastDeltaPercent(measured))).toBe(
      "多 12%",
    );
    // Feeding radiation_delta_pct directly here (the original bug) would
    // have produced "多 25%" instead.
    expect(forecastDeltaHeadline(measured.radiation_delta_pct)).toBe("多 25%");
  });
});

describe("showsPredictedKwh (existing, unaffected by §10/§11)", () => {
  it("is false for conditions mode and a null source", () => {
    expect(showsPredictedKwh(source("conditions", 1, null))).toBe(false);
    expect(showsPredictedKwh(null)).toBe(false);
  });

  it("is true for measured/seasonal", () => {
    expect(showsPredictedKwh(source("measured", 1, 1))).toBe(true);
    expect(showsPredictedKwh(source("seasonal", 1, 1))).toBe(true);
  });
});
