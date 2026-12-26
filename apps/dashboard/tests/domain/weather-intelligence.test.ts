import { describe, expect, it } from "vitest";
import {
  consensus,
  inQuietHours,
  modelWeights,
  physicalEnergy,
  solarHours,
} from "@/domain/weather-intelligence";
import { selectSolarModel } from "@/domain/solar-model";
import {
  weatherPreferencesSchema,
  type WeatherHour,
  type WeatherRun,
} from "@/contracts/weather-intelligence";

const point = (time: string, temperature = 20): WeatherHour => ({
  time,
  temperature_c: temperature,
  rain_mm: 0,
  rain_probability: 0,
  wind_kmh: 5,
  humidity_pct: 40,
  visibility_m: 5000,
  cloud_pct: 20,
  ghi_wm2: 500,
  gti_wm2: 500,
});
const run = (model: string, temperature: number): WeatherRun => ({
  source: "test",
  model,
  fetched_at: "2026-10-12T00:00:00.000Z",
  initialized_at: null,
  solar_days: [],
  hours: [point("2026-10-12T04:00:00.000Z", temperature)],
});
describe("forecast consensus", () => {
  it("reports model spread without pretending it is calibrated confidence", () => {
    const h = consensus(
      [run("a", 18), run("b", 22)],
      new Date("2026-10-12T01:00:00Z"),
      [],
    )[0]!;
    expect(h).toMatchObject({
      temperature_c: 20,
      temperature_low_c: 18,
      temperature_high_c: 22,
      model_count: 2,
    });
    expect(
      consensus([run("a", 18)], new Date("2026-10-12T01:00:00Z"), [])[0]!
        .temperature_low_c,
    ).toBeNull();
    expect(
      consensus([run("a", 18)], new Date("2026-10-12T12:00:00Z"), []),
    ).toEqual([]);
  });
  it("does not learn from sparse or incomparable lead-time observations", () => {
    expect(
      modelWeights(
        ["a", "b"],
        [
          {
            model: "a",
            lead_hours: 24,
            samples: 100,
            temperature_mae_c: 1,
            solar_mae_kwh: null,
          },
        ],
        30,
      ),
    ).toEqual({ a: 0.5, b: 0.5 });
    expect(
      modelWeights(
        ["a", "b"],
        [
          {
            model: "a",
            lead_hours: 24,
            samples: 30,
            temperature_mae_c: 1,
            solar_mae_kwh: null,
          },
          {
            model: "b",
            lead_hours: 24,
            samples: 30,
            temperature_mae_c: 3,
            solar_mae_kwh: null,
          },
        ],
        30,
      ).a,
    ).toBeCloseTo(0.75);
  });
  it("uses Shanghai natural days for solar allocation and does not generate energy at night", () => {
    const r = run("a", 20);
    r.hours = [
      point("2026-10-11T17:00:00.000Z"),
      point("2026-10-12T04:00:00.000Z"),
      { ...point("2026-10-12T12:00:00.000Z"), gti_wm2: 0 },
    ];
    const hours = solarHours(r, null, new Map([["2026-10-12", 10]]));
    expect(hours.map((h) => h.energy_kwh)).toEqual([5, 5, 0]);
    expect(solarHours(r, null, new Map())[0]!.energy_kwh).toBeNull();
  });
  it("accounts for cell heating and inverter clipping when ratings are supplied", () => {
    const system = {
      capacity_kw: 5,
      inverter_kw: 3,
      temperature_coefficient: -0.004,
      noct_c: 45,
      efficiency: 0.96,
    };
    expect(
      physicalEnergy(
        { ...point("2026-10-12T04:00:00Z"), gti_wm2: 1000 },
        system,
      ),
    ).toBe(3);
    expect(
      physicalEnergy(
        { ...point("2026-10-12T04:00:00Z"), gti_wm2: null },
        system,
      ),
    ).toBeNull();
  });
  it("applies quiet hours across midnight in Shanghai and allows disabling the interval", () => {
    const prefs = weatherPreferencesSchema.parse({});
    expect(inQuietHours(new Date("2026-10-12T15:00:00Z"), prefs)).toBe(true);
    expect(inQuietHours(new Date("2026-10-12T04:00:00Z"), prefs)).toBe(false);
    expect(
      inQuietHours(new Date("2026-10-12T15:00:00Z"), {
        ...prefs,
        quiet_start: 7,
        quiet_end: 7,
      }),
    ).toBe(false);
  });
});
describe("solar model selection", () => {
  it("keeps the simple model without adequate chronological validation", () => {
    const model = selectSolarModel(
      Array.from({ length: 15 }, (_, i) => ({
        date: `2026-09-${String(i + 1).padStart(2, "0")}`,
        ghi: i + 1,
        temperature: 20,
        cloud: 20,
        actual: 2 * (i + 1),
      })),
    );
    expect(model.method).toBe("linear");
    expect(model.validation_samples).toBe(0);
  });
  it("can select a multivariable model when later dates repeatedly benefit from temperature information", () => {
    const rows = Array.from({ length: 90 }, (_, i) => {
      const ghi = 1 + (i % 7),
        temperature = 10 + ((i * 11) % 25),
        cloud = (i * 13) % 100;
      return {
        date: new Date(Date.UTC(2026, 6, 1 + i)).toISOString().slice(0, 10),
        ghi,
        temperature,
        cloud,
        actual: 2 * ghi + 0.4 * temperature,
      };
    });
    const model = selectSolarModel(rows);
    expect(model.method).toBe("ridge");
    expect(model.candidate_mae!).toBeLessThan(model.baseline_mae!);
    expect(model.validation_samples).toBeGreaterThanOrEqual(20);
    const prefix = selectSolarModel(rows.slice(0, 50));
    rows[89]!.actual = 99999;
    expect(selectSolarModel(rows.slice(0, 50))).toEqual(
      expect.objectContaining({
        method: prefix.method,
        baseline_mae: prefix.baseline_mae,
        candidate_mae: prefix.candidate_mae,
      }),
    );
  });
});
